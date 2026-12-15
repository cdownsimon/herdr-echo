import assert from "node:assert/strict";
import test from "node:test";
import { createHostEnv, find, findAll, flushMicrotasks, ok } from "./e2e/harness.mjs";

function assertZeroEventHandlers(nodes, label) {
  const stack = [...nodes];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    const handlerKeys = Object.keys(node.handlers ?? {});
    assert.equal(
      handlerKeys.length,
      0,
      `${label}: forbidden handler(s) [${handlerKeys.join(", ")}] inside v_virtual_list node ${node.elementId ?? node.kind}`,
    );
    const onCall = (node.calls ?? []).find(([method]) => typeof method === "string" && method.startsWith("on_"));
    assert.equal(
      onCall,
      undefined,
      `${label}: forbidden ${onCall?.[0]}() call inside v_virtual_list node ${node.elementId ?? node.kind}`,
    );
    for (const child of node.childrenList ?? []) stack.push(child);
  }
}

function assertValidVlist(list, label) {
  assert.ok(list && list.kind === "vlist", `${label}: files-list must be a vlist`);
  assert.equal(list.vlistSizes.length, list.vlistCount, `${label}: sizes length matches count`);
  const keys = new Array(list.vlistCount);
  for (let i = 0; i < list.vlistCount; i++) {
    const s = list.vlistSizes[i];
    assert.ok(typeof s === "number" && Number.isFinite(s) && s > 0, `${label}: size[${i}] must be finite > 0, got ${s}`);
    const k = list.vlistKeyFn(i);
    assert.ok(typeof k === "string" && k.length > 0, `${label}: key[${i}] must be non-empty string`);
    keys[i] = k;
  }
  assert.equal(new Set(keys).size, list.vlistCount, `${label}: all virtual keys must be unique`);
  return keys;
}

function viewportRangeFor(sizes, viewportHeight, scrollTop = 0) {
  let y = 0;
  let start = sizes.length;
  let end = 0;
  const bottom = scrollTop + viewportHeight;
  for (let i = 0; i < sizes.length; i++) {
    const nextY = y + sizes[i];
    if (nextY > scrollTop && y < bottom) {
      if (start === sizes.length) start = i;
      end = i + 1;
    }
    y = nextY;
  }
  return start <= end ? { start, end } : { start: 0, end: 0 };
}

function sumSizes(sizes) {
  let total = 0;
  for (let i = 0; i < sizes.length; i++) total += sizes[i];
  return total;
}

function makeListing(dirPath, entries) {
  return ok(`${dirPath}\0` + entries.map(([kind, name]) => `${kind}\0${name}\0`).join(""));
}

test("Files sidebar virtualizes a 5,000-row tree across arbitrary ranges with unique keys, cached steady geometry, pending-read reuse, O(subtree) active animation, and zero in-item handlers", async () => {
  const dirs = Array.from({ length: 11 }, (_, i) => `dir-${String(i).padStart(2, "0")}`);
  const rootEntries = [
    ["d", "Active"],
    ...dirs.map(name => ["d", name]),
    ["d", "ColdPending"],
    ["f", "files-spacer-top"],
    ["f", "files-spacer-bottom"],
    ["f", "files-notice-truncated"],
    ["f", "files-departing-collision"],
  ];
  const subEntries = Array.from({ length: 500 }, (_, i) => ["f", `file-${String(i).padStart(3, "0")}.js`]);
  const activeEntries = Array.from({ length: 20 }, (_, i) => ["f", `act-${String(i).padStart(2, "0")}.js`]);
  let holdColdRead = null;
  const env = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") {
        const target = args.at(-1);
        if (target === "/repo") return makeListing("/repo", rootEntries);
        if (target === "/repo/Active") return makeListing(target, activeEntries);
        if (target === "/repo/ColdPending") return new Promise(resolve => { holdColdRead = resolve; });
        return makeListing(target, subEntries);
      }
      return ok("");
    },
  });
  const sb = await env.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: true });
  await flushMicrotasks(12);
  for (const name of dirs) {
    sb.view.folders.add(name);
    sb.view.entries.set(name, subEntries.map(([, fileName]) => ({ name: fileName, dir: false })));
  }
  sb.view.listingVersion = (sb.view.listingVersion ?? 0) + 1;

  assert.equal(sb.view.treeScroll.isVirtual, true, "sidebar allocates a VirtualListScrollHandle in initSidebar");
  const frame1 = sb.render();
  const list1 = find(frame1, "files-list");
  // top spacer (1) + 5,000 capped rows + truncated notice (1) + bottom spacer (1) = 5,003
  assert.equal(list1.vlistCount, 5003);
  const allKeys = assertValidVlist(list1, "steady 5,000-row tree");
  assert.equal(allKeys[0], "files-spacer-top");
  assert.equal(allKeys.at(-2), "files-notice-truncated");
  assert.equal(allKeys.at(-1), "files-spacer-bottom");
  assertZeroEventHandlers(list1.childrenList, "steady 5,000-row head slice");

  // R7 Finding 3 (High): folding a folder at the 5,000-row cap when enough open tail content exists to refill
  // the whole cap must NOT jump +13,972pt (5,003 -> 5,502 slots) on the click frame, keeps the truncation notice
  // pinned, and streams the newly admitted tail rows smoothly into the final 5,000-row identity!
  {
    const capDirs = Array.from({ length: 12 }, (_, i) => `d${String(i).padStart(2, "0")}`);
    const capChildren = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
    const capEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") {
          const target = args.at(-1);
          if (target === "/repo") return makeListing("/repo", capDirs.map(d => ["d", d]));
          return makeListing(target, capChildren);
        }
        return ok("");
      },
    });
    const sbCap = await capEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    capEnv.store.set("echo.system", { reduceMotion: true });
    for (let i = capDirs.length - 1; i >= 0; i--) {
      sbCap.view.toggleFolder(capDirs[i], sbCap.cx);
      await flushMicrotasks(6);
    }
    sbCap.render();
    capEnv.store.set("echo.system", { reduceMotion: false });
    const capPreList = find(sbCap.render(), "files-list");
    const capPreKeys = assertValidVlist(capPreList, "R7 F3 capped pre-fold");
    const capPreH = sumSizes(capPreList.vlistSizes);
    assert.equal(capPreList.vlistCount, 5003);
    assert.equal(capPreH, 130051);
    const noticeIdxPre = capPreKeys.indexOf("files-notice-truncated");
    let noticeYPre = 0;
    for (let i = 0; i < noticeIdxPre; i++) noticeYPre += capPreList.vlistSizes[i];
    // Fold first directory d00!
    sbCap.view.toggleFolder("d00", sbCap.cx);
    const capClickList = find(sbCap.render(), "files-list");
    const capClickKeys = assertValidVlist(capClickList, "R7 F3 capped click frame");
    const capClickH = sumSizes(capClickList.vlistSizes);
    assert.equal(capClickList.vlistCount, 5003, `capped fold must keep 5,003 slots, not 5,502 (R7 F3)`);
    assert.ok(Math.abs(capClickH - capPreH) < 0.5,
      `capped fold must NOT grow by 13,972pt on click frame (${capPreH} -> ${capClickH}) (R7 F3)`);
    const noticeIdxClick = capClickKeys.indexOf("files-notice-truncated");
    let noticeYClick = 0;
    for (let i = 0; i < noticeIdxClick; i++) noticeYClick += capClickList.vlistSizes[i];
    assert.ok(Math.abs(noticeYClick - noticeYPre) < 0.5,
      `truncation notice stays pinned at y=${noticeYPre} on click frame (got ${noticeYClick}) (R7 F3)`);
    // Mid-close stays bounded at 140,051pt and notice stays pinned!
    // R8 Mutation 1: fold newly admitted d10 at 45ms while d00 is still closing -> must stay pinned at 140,051pt
    // (bypassing the dynamic height limit jumps 140,051 -> 153,559.01!).
    await sbCap.pumpLayout();
    await capEnv.advanceTimers(45);
    const capMidList = find(sbCap.render(), "files-list");
    const capMidKeys = assertValidVlist(capMidList, "R7 F3 / R8 Mut 1 capped mid-close");
    assert.ok(Math.abs(sumSizes(capMidList.vlistSizes) - capPreH) < 0.5, "capped mid-close keeps bounded scroll extent");
    assert.ok(capMidKeys.includes("files-row-d10"), "d10 admitted into visible capped list at 45ms");
    sbCap.view.toggleFolder("d10", sbCap.cx);
    const capSecondList = find(sbCap.render(), "files-list");
    const capSecondKeys = assertValidVlist(capSecondList, "R8 Mut 1 second fold d10 at cap");
    const capSecondH = sumSizes(capSecondList.vlistSizes);
    assert.ok(Math.abs(capSecondH - capPreH) < 0.5,
      `folding newly admitted d10 at 45ms must stay capped at ${capPreH}pt (got ${capSecondH}) (R8 Mut 1)`);
    assert.equal(capSecondKeys.at(-2), "files-notice-truncated", "truncation notice stays pinned during second cap fold");
    await sbCap.pumpLayout();
    // Settle -> d00 and d10 closed, newly admitted d11 tail rows occupy final slots!
    await capEnv.advanceTimers(300);
    const capFinalList = find(sbCap.render(), "files-list");
    const capFinalKeys = assertValidVlist(capFinalList, "R7 F3 capped settled");
    assert.equal(capFinalList.vlistCount, 5003);
    assert.equal(sumSizes(capFinalList.vlistSizes), capPreH);
    assert.equal(capFinalKeys.at(-2), "files-notice-truncated");
    assert.ok(capFinalKeys.at(-3).startsWith("files-row-d11/"), `settled tail admits d11/* rows, got ${capFinalKeys.at(-3)} (R7 F3)`);
    await sbCap.close();
  }

  // Harness guard catches event registration even on a discarded builder inside v_virtual_list render(range).
  const origRow = sb.view.row;
  sb.view.row = function (...args) {
    origRow.apply(this, args).on_window_mouse_up("right", () => {});
    return origRow.apply(this, args);
  };
  assert.throws(
    () => list1.vlistRender({ start: 1, end: 2 }),
    /GPUI v_virtual_list forbids registering on_window_mouse_up/,
    "discarded builder registering on_* inside v_virtual_list must throw immediately",
  );
  sb.view.row = origRow;

  // Steady-state cache reuse BEFORE clearing folders (true steady state, 0 RefreshRows effects).
  const steadyVirtual = sb.view.treeRowCache.virtual;
  assert.ok(steadyVirtual);
  const frameSteady2 = sb.render();
  const listSteady2 = find(frameSteady2, "files-list");
  assert.equal(sb.view.treeRowCache.virtual, steadyVirtual, "steady 5,000-row re-render reuses cached virtual tree");
  assert.equal(listSteady2.vlistSizes, list1.vlistSizes, "steady 5,000-row re-render reuses sizes array reference");

  // Non-zero middle and tail slices (catches start-at-zero range bugs and checks truncated notice & bottom spacer).
  const midSlice = list1.vlistRender({ start: 2500, end: 2512 });
  assert.equal(midSlice.length, 12);
  assert.equal(midSlice[0].elementId, allKeys[2500]);
  assert.equal(midSlice[11].elementId, allKeys[2511]);
  assertZeroEventHandlers(midSlice, "middle slice");

  const tailSlice = list1.vlistRender({ start: 4998, end: 5003 });
  assert.equal(tailSlice.length, 5);
  assert.equal(tailSlice[0].elementId, allKeys[4998]);
  assert.equal(tailSlice[2].elementId, allKeys[5000]);
  assertZeroEventHandlers(tailSlice, "tail slice including truncated notice and bottom spacer");

  // R2 Finding 7: 4,500+ row tree with 1 active disclosure must NOT scan or reallocate distant unaffected siblings on 16ms frames.
  sb.view.folders.clear();
  for (const name of dirs.slice(0, 9)) sb.view.folders.add(name); // 9 * 500 = 4,500 children
  sb.view.treeMotion.effects.clear();
  sb.view.treeMotion.rows.clear();
  sb.view.treeRowCache = null;
  sb.render();
  sb.view.toggleFolder("Active", sb.cx);
  await flushMicrotasks(12);
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(16);
  const animWarmFrame = sb.render();
  const animPlan = sb.view.treeRowCache.animPlan;
  assert.ok(animPlan, "segment animation plan built during active disclosure");
  const distantTailOffset = 500;
  const animWarmList = find(animWarmFrame, "files-list");
  const distantKey0 = animWarmList.vlistKeyFn(animWarmList.vlistCount - distantTailOffset);
  assert.ok(distantKey0.startsWith("files-row-"), `distant sibling resolves cleanly (${distantKey0})`);
  const cachedStaticIdx = animPlan.staticSlots.findIndex(s => s?.vkey === distantKey0);
  assert.ok(cachedStaticIdx >= 0, "static slot descriptor cached on first lookup");
  const staticSlotRef1 = animPlan.staticSlots[cachedStaticIdx];

  let indexedReads = 0;
  const rawVisible = sb.view.treeRowCache.visibleRows;
  sb.view.treeRowCache.visibleRows = new Proxy(rawVisible, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) indexedReads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  let rowBuildersDuringTick = 0;
  const realRow = sb.view.row;
  sb.view.row = function (...args) {
    rowBuildersDuringTick++;
    return realRow.apply(this, args);
  };
  await env.advanceTimers(16);
  const animTickFrame = sb.render();
  const animTickList = find(animTickFrame, "files-list");
  assert.ok(indexedReads < 120,
    `active 20-child disclosure in 4,500-row tree must not scan unaffected siblings, got ${indexedReads} indexed reads`);
  assert.ok(rowBuildersDuringTick <= 100, `row builder calls bounded to slice (${rowBuildersDuringTick})`);
  // Resolve the same distant static sibling across frames -> must reuse the exact same descriptor object!
  assert.equal(animTickList.vlistKeyFn(animTickList.vlistCount - distantTailOffset), distantKey0);
  assert.equal(sb.view.treeRowCache.animPlan.staticSlots[cachedStaticIdx], staticSlotRef1,
    "distant static sibling descriptor object identity is preserved across 16ms ticks");
  await env.advanceTimers(16);
  const animTickFrame2 = sb.render();
  const animTickList2 = find(animTickFrame2, "files-list");
  assert.equal(animTickList2.vlistKeyFn(animTickList2.vlistCount - distantTailOffset), distantKey0);
  assert.equal(sb.view.treeRowCache.animPlan.staticSlots[cachedStaticIdx], staticSlotRef1,
    "static sibling slot object remains identical on consecutive animation ticks");
  sb.view.row = realRow;
  sb.view.treeRowCache.visibleRows = rawVisible;
  await env.advanceTimers(250);

  // Pending cold read with no loaded children must NOT defeat steady geometry reuse on unrelated open branches.
  sb.view.folders.clear();
  sb.view.folders.add("dir-00");
  sb.view.listingVersion++;
  sb.render();
  sb.view.treeMotion.effects.clear();
  sb.view.treeRowCache = null;
  sb.render();
  sb.view.toggleFolder("ColdPending", sb.cx);
  await flushMicrotasks(4);
  assert.ok(holdColdRead, "ColdPending directory read is held in flight");
  const heldFrame1 = sb.render();
  const heldVirtual1 = sb.view.treeRowCache.virtual;
  assert.ok(heldVirtual1, "pending cold read still caches stable virtual geometry");
  const heldFrame2 = sb.render();
  assert.equal(sb.view.treeRowCache.virtual, heldVirtual1, "repaints during held cold read reuse cached geometry");
  assert.equal(find(heldFrame2, "files-list").vlistSizes, find(heldFrame1, "files-list").vlistSizes);
  holdColdRead(makeListing("/repo/ColdPending", []));
  await flushMicrotasks(8);

  // Synthetic-looking filenames at root produce distinct files-row-* keys with zero collisions.
  sb.view.folders.clear();
  sb.view.treeMotion.effects.clear();
  sb.view.treeRowCache = null;
  const rootFrame = sb.render();
  const rootList = find(rootFrame, "files-list");
  const rootKeys = assertValidVlist(rootList, "collision filenames at root");
  assert.ok(rootKeys.includes("files-row-files-spacer-top"));
  assert.ok(rootKeys.includes("files-row-files-spacer-bottom"));
  assert.ok(rootKeys.includes("files-row-files-notice-truncated"));
  assert.ok(rootKeys.includes("files-row-files-departing-collision"));

  await sb.close();
  assert.equal(sb.view.treeScroll, null, "close releases and clears treeScroll");
  assert.ok(env.scrollHandles.some(h => h.isVirtual && h.released));
});

test("Files virtualized interactions isolate dropped cached frames, A->B->A sessions, pre-render removals, press ownership, stale wheel/hover, and outside releases", async () => {
  let repoEntries = [["d", "src"], ["f", "a-only.js"], ["f", "a.js"], ["f", "b.js"]];
  const dirListings = {
    "/repo/src": [["f", "index.js"]],
    "/B": [["f", "b-only.js"], ["f", "a.js"]],
  };
  const env = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") {
        const target = args.at(-1);
        if (target === "/repo") return makeListing("/repo", repoEntries);
        return makeListing(target, dirListings[target] ?? []);
      }
      return ok("");
    },
  });
  const sb = await env.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: true });
  await flushMicrotasks(12);

  const clickVirtual = async (frame, key, clickCount = 1, localY = null) => {
    const body = find(frame, "files-list-body");
    const vp = find(frame, "files-list-viewport");
    const list = find(frame, "files-list");
    assert.equal(find(frame, key)?.handlers?.on_click, undefined, "row inside v_virtual_list must have no on_click");
    const downEvent = localY === null ? { click_count: clickCount } : { click_count: clickCount, local_position: { x: 20, y: localY } };
    body.handlers["on_mouse_down:left"](downEvent, sb.cx);
    list.handlers.on_item_click(key, sb.cx);
    vp.handlers["on_window_mouse_up:left"]?.({}, sb.cx);
    await env.advanceTimers(0);
  };

  // Single-click file opens preview tab; double-click keeps it; folder double-click is ignored.
  const frameA1 = sb.render();
  const listA1 = find(frameA1, "files-list");
  const bodyA1 = find(frameA1, "files-list-body");
  const vpA1 = find(frameA1, "files-list-viewport");
  await clickVirtual(frameA1, "files-row-a.js", 1);
  assert.equal(Object.values(env.store.get("echo-files.viewers") ?? {})[0].preview, true);
  await clickVirtual(sb.render(), "files-row-a.js", 2);
  assert.equal(Object.values(env.store.get("echo-files.viewers") ?? {})[0].preview, false);
  await clickVirtual(sb.render(), "files-row-src", 2);
  assert.equal(sb.view.folders.has("src"), false);
  await clickVirtual(sb.render(), "files-row-src", 1);
  await flushMicrotasks(12);
  assert.equal(sb.view.folders.has("src"), true);

  // Cancelled double-press released via on_window_mouse_up (upper/left outside coords, lower far edge, AND deferred timer)
  // must NOT leak click_count=2.
  const fCancel = sb.render();
  find(fCancel, "files-list-body").handlers["on_mouse_down:left"]({ click_count: 2 }, sb.cx);
  find(fCancel, "files-list-viewport").handlers["on_window_mouse_up:left"]({ local_position: { x: -30, y: -30 } }, sb.cx);
  find(fCancel, "files-list").handlers.on_item_click("files-row-b.js", sb.cx);
  const bEntry = Object.values(env.store.get("echo-files.viewers") ?? {}).find(v => v.file.path === "/repo/b.js");
  assert.equal(bEntry.preview, true, "outside release clears double-press synchronously before later key-only click");

  // R3 Mutation C: lower far edge (positive y > bounds.height) clears press synchronously BEFORE 0ms timer!
  find(fCancel, "files-list-body").handlers["on_mouse_down:left"]({ click_count: 2 }, sb.cx);
  find(fCancel, "files-list-viewport").handlers["on_window_mouse_up:left"](
    { local_position: { x: 20, y: 200 }, bounds: { width: 260, height: 160 } },
    sb.cx,
  );
  let lowerEdgeCount = null;
  const origClickLower = sb.view.clickFile;
  sb.view.clickFile = function (relative, event, c) {
    lowerEdgeCount = event?.click_count ?? 1;
    return origClickLower.call(this, relative, event, c);
  };
  find(fCancel, "files-list").handlers.on_item_click("files-row-b.js", sb.cx);
  sb.view.clickFile = origClickLower;
  assert.equal(lowerEdgeCount, 1, "lower far-edge window release clears double-press synchronously before 0ms timer");

  // Also verify with hoverScrollbars=false that empty-event window mouse-up retires press on next turn without needing on_hover.
  const sbDefault = await env.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: false });
  await flushMicrotasks(12);
  const fDef = sbDefault.render();
  assert.equal(find(fDef, "files-list-viewport").handlers.on_hover, undefined, "hoverScrollbars=false has no on_hover");
  find(fDef, "files-list-body").handlers["on_mouse_down:left"]({ click_count: 2 }, sbDefault.cx);
  find(fDef, "files-list-viewport").handlers["on_window_mouse_up:left"]({}, sbDefault.cx);
  await env.advanceTimers(0);
  find(fDef, "files-list").handlers.on_item_click("files-row-b.js", sbDefault.cx);
  const bDefEntry = Object.values(env.store.get("echo-files.viewers") ?? {}).find(v => v.file.path === "/repo/b.js");
  assert.equal(bDefEntry.preview, true, "window mouse-up retires unconsumed press even with hoverScrollbars=false");
  await sbDefault.close();

  // R1 Finding 1: visit A -> commit B -> render cached return to A -> switch back to B before A follows.
  // The dropped cached-A frame must NEVER open a file or menu under /B!
  env.spaces = [{ id: "space-2", active: true, name: "B", folder: "/B", machine: null, tabs: [{ id: "tab-2", active: true }] }];
  env.panes = [{ pane: "pane-2", tab: "tab-2", cwd: "/B", focused: true }];
  await sb.pumpLayout();
  await flushMicrotasks(12);
  assert.equal(sb.view.root, "/B");

  // Switch back to A and render ONCE without pumping files-follow-A (cached destination frame for A).
  // Capture cached A's viewport and default scrollbar handlers as well (R3 Finding 5).
  env.spaces = [{ id: "space-1", active: true, name: "A", folder: "/repo", machine: null, tabs: [{ id: "tab-1", active: true }] }];
  env.panes = [{ pane: "pane-1", tab: "tab-1", cwd: "/repo", focused: true }];
  const cachedAFrame = sb.render();
  const cachedAList = find(cachedAFrame, "files-list");
  const cachedAVp = find(cachedAFrame, "files-list-viewport");
  assert.ok(cachedAList, "cached return to A renders cached snapshot");
  assert.equal(find(cachedAFrame, "files-list-pill-scrollbar"), null, "non-live cached frame does not mount hover pill");

  // Also test cached A in default-scrollbar mode (hoverScrollbars=false) for R3 Finding 5!
  const sbDefDrop = await env.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: false });
  await flushMicrotasks(12);
  sbDefDrop.render(); // commits /repo (A)
  env.spaces = [{ id: "space-2", active: true, name: "B", folder: "/B", machine: null, tabs: [{ id: "tab-2", active: true }] }];
  env.panes = [{ pane: "pane-2", tab: "tab-2", cwd: "/B", focused: true }];
  await sbDefDrop.pumpLayout();
  await flushMicrotasks(12);
  const frameBDef = sbDefDrop.render();
  find(frameBDef, "files-list-viewport").handlers.on_size_change({ width: 260, height: 160 }, sbDefDrop.cx);
  assert.equal(sbDefDrop.view.treeEdges.viewport, 160);
  // Render cached A while B is still committed, then immediately return to B without following A!
  env.spaces = [{ id: "space-1", active: true, name: "A", folder: "/repo", machine: null, tabs: [{ id: "tab-1", active: true }] }];
  env.panes = [{ pane: "pane-1", tab: "tab-1", cwd: "/repo", focused: true }];
  const cachedADefFrame = sbDefDrop.render();
  const cachedADefBar = find(cachedADefFrame, "files-list-default-scrollbar");
  const cachedADefVp = find(cachedADefFrame, "files-list-viewport");
  env.spaces = [{ id: "space-2", active: true, name: "B", folder: "/B", machine: null, tabs: [{ id: "tab-2", active: true }] }];
  env.panes = [{ pane: "pane-2", tab: "tab-2", cwd: "/B", focused: true }];
  cachedADefVp.handlers.on_size_change({ width: 260, height: 22 }, sbDefDrop.cx);
  assert.equal(sbDefDrop.view.treeEdges.viewport, 160, "discarded cached A on_size_change must NOT overwrite B viewport");
  cachedADefBar.handlers["on_mouse_down:left"]({}, sbDefDrop.cx);
  assert.equal(sbDefDrop.view.treeEdgeDrag ?? null, null, "discarded cached A default bar must NOT start B tracker");
  // Pre-switch B bar (retired when cached A replaced it) must also stay inert; fresh live B frame starts drag cleanly,
  // and cached A's window mouse-up must NOT stop B's active drag!
  find(frameBDef, "files-list-default-scrollbar").handlers["on_mouse_down:left"]({}, sbDefDrop.cx);
  assert.equal(sbDefDrop.view.treeEdgeDrag ?? null, null, "pre-switch B bar retired by cached A stays inert");
  const frameBDef2 = sbDefDrop.render();
  find(frameBDef2, "files-list-default-scrollbar").handlers["on_mouse_down:left"]({}, sbDefDrop.cx);
  assert.ok(sbDefDrop.view.treeEdgeDrag, "real B default bar starts drag tracker");
  cachedADefBar.handlers["on_window_mouse_up:left"]({}, sbDefDrop.cx);
  assert.ok(sbDefDrop.view.treeEdgeDrag, "discarded cached A window release must NOT stop B's active drag");

  // R4 Finding 5 (Medium): releasing drag while cached A is displayed, then abandoned return to B, must NOT strand tracker!
  let defDropReads = 0;
  sbDefDrop.view.treeScroll.offset = () => { defDropReads++; return { x: 0, y: 10 }; };
  sbDefDrop.view.treeScroll.content_size = () => ({ width: 260, height: 1000 });
  sbDefDrop.view.treeScroll.viewport_size = () => ({ width: 260, height: 160 });
  env.spaces = [{ id: "space-1", active: true, name: "A", folder: "/repo", machine: null, tabs: [{ id: "tab-1", active: true }] }];
  env.panes = [{ pane: "pane-1", tab: "tab-1", cwd: "/repo", focused: true }];
  const cachedADefDuringDrag = sbDefDrop.render();
  find(cachedADefDuringDrag, "files-list-default-scrollbar").handlers["on_window_mouse_up:left"]({}, sbDefDrop.cx);
  find(frameBDef2, "files-list-default-scrollbar").handlers["on_window_mouse_up:left"]({}, sbDefDrop.cx);
  env.spaces = [{ id: "space-2", active: true, name: "B", folder: "/B", machine: null, tabs: [{ id: "tab-2", active: true }] }];
  env.panes = [{ pane: "pane-2", tab: "tab-2", cwd: "/B", focused: true }];
  defDropReads = 0;
  await env.advanceTimers(1000);
  assert.equal(sbDefDrop.view.treeEdgeDrag, null, "default drag released during cached A must NOT strand tracker");
  assert.equal(sbDefDrop.view.treeEdgeDragging, false);
  assert.equal(defDropReads, 0, "zero stranded handle reads after releasing default drag during cached destination");

  // Also test releasing B's drag via B's originating bar BEFORE cached A renders (while placeKey moved to A)!
  const frameBDef3 = sbDefDrop.render();
  const bDefBar3 = find(frameBDef3, "files-list-default-scrollbar");
  bDefBar3.handlers["on_mouse_down:left"]({}, sbDefDrop.cx);
  assert.ok(sbDefDrop.view.treeEdgeDrag);
  env.spaces = [{ id: "space-1", active: true, name: "A", folder: "/repo", machine: null, tabs: [{ id: "tab-1", active: true }] }];
  env.panes = [{ pane: "pane-1", tab: "tab-1", cwd: "/repo", focused: true }];
  bDefBar3.handlers["on_window_mouse_up:left"]({}, sbDefDrop.cx);
  assert.equal(sbDefDrop.view.treeEdgeDrag, null, "originating bar retires its own active drag even after space changed");
  await sbDefDrop.close();

  // R4 Finding 5 in hover mode: start B hover drag, render cached A, release while A displayed, return to B -> 0 stranded reads!
  env.spaces = [{ id: "space-2", active: true, name: "B", folder: "/B", machine: null, tabs: [{ id: "tab-2", active: true }] }];
  env.panes = [{ pane: "pane-2", tab: "tab-2", cwd: "/B", focused: true }];
  const sbHoverDrop = await env.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: true });
  await flushMicrotasks(12);
  let hovDropReads = 0;
  sbHoverDrop.view.treeScroll.offset = () => { hovDropReads++; return { x: 0, y: 0 }; };
  sbHoverDrop.view.treeScroll.content_size = () => ({ width: 260, height: 1000 });
  sbHoverDrop.view.treeScroll.viewport_size = () => ({ width: 260, height: 160 });
  const hovB1 = sbHoverDrop.render();
  find(hovB1, "files-list-viewport").handlers.on_hover(true, sbHoverDrop.cx);
  const hovB2 = sbHoverDrop.render();
  const hovNativeB = find(hovB2, "files-list-native-scrollbar");
  hovNativeB.handlers["on_mouse_down:left"]({}, sbHoverDrop.cx);
  assert.equal(sbHoverDrop.view._scrollThumbState?.get("files-list")?.dragging, true);
  // Seed cached A snapshot then switch to A, render cached A, release, and return to B!
  env.spaces = [{ id: "space-1", active: true, name: "A", folder: "/repo", machine: null, tabs: [{ id: "tab-1", active: true }] }];
  env.panes = [{ pane: "pane-1", tab: "tab-1", cwd: "/repo", focused: true }];
  sbHoverDrop.render();
  hovNativeB.handlers["on_window_mouse_up:left"]({}, sbHoverDrop.cx);
  env.spaces = [{ id: "space-2", active: true, name: "B", folder: "/B", machine: null, tabs: [{ id: "tab-2", active: true }] }];
  env.panes = [{ pane: "pane-2", tab: "tab-2", cwd: "/B", focused: true }];
  hovDropReads = 0;
  await env.advanceTimers(1000);
  assert.equal(sbHoverDrop.view._scrollThumbState?.get("files-list")?.dragging ?? false, false,
    "hover drag released during cached destination must NOT strand tracker");
  assert.equal(hovDropReads, 0, "zero stranded handle reads in hover mode after releasing during cached destination");

  // R5 Mutation 4: originating hover release after selected space changes (BEFORE cached frame renders) retires its own drag!
  const hovB3 = sbHoverDrop.render();
  find(hovB3, "files-list-viewport").handlers.on_hover(true, sbHoverDrop.cx);
  const hovB4 = sbHoverDrop.render();
  const hovOriginB = find(hovB4, "files-list-native-scrollbar");
  hovOriginB.handlers["on_mouse_down:left"]({}, sbHoverDrop.cx);
  assert.equal(sbHoverDrop.view._scrollThumbState?.get("files-list")?.dragging, true);
  env.spaces = [{ id: "space-1", active: true, name: "A", folder: "/repo", machine: null, tabs: [{ id: "tab-1", active: true }] }];
  env.panes = [{ pane: "pane-1", tab: "tab-1", cwd: "/repo", focused: true }];
  // Do NOT render cached A yet: dispatch originating hover mouse-up directly!
  hovOriginB.handlers["on_window_mouse_up:left"]({}, sbHoverDrop.cx);
  assert.equal(sbHoverDrop.view._scrollThumbState?.get("files-list")?.dragging, false,
    "originating hover release retires its own drag even after space changed before cached render (R5 Mut 4)");

  // R5 Finding 5 (Medium):
  // (a) Remount after error in hover mode: old wrapper that owned drag 1 must NOT stop new mount's drag 2!
  env.spaces = [{ id: "space-2", active: true, name: "B", folder: "/B", machine: null, tabs: [{ id: "tab-2", active: true }] }];
  env.panes = [{ pane: "pane-2", tab: "tab-2", cwd: "/B", focused: true }];
  const hovRemount1 = sbHoverDrop.render();
  find(hovRemount1, "files-list-viewport").handlers.on_hover(true, sbHoverDrop.cx);
  const hovRemount1Pill = sbHoverDrop.render();
  const hovOldOwner = find(hovRemount1Pill, "files-list-native-scrollbar");
  hovOldOwner.handlers["on_mouse_down:left"]({}, sbHoverDrop.cx);
  assert.equal(sbHoverDrop.view._scrollThumbState?.get("files-list")?.dragging, true);
  sbHoverDrop.view.treeError = "disk offline";
  sbHoverDrop.render();
  sbHoverDrop.view.treeError = null;
  sbHoverDrop.view.listingVersion++;
  const hovRemount2 = sbHoverDrop.render();
  find(hovRemount2, "files-list-viewport").handlers.on_hover(true, sbHoverDrop.cx);
  const hovRemount2Pill = sbHoverDrop.render();
  const hovNewOwner = find(hovRemount2Pill, "files-list-native-scrollbar");
  hovNewOwner.handlers["on_mouse_down:left"]({}, sbHoverDrop.cx);
  assert.equal(sbHoverDrop.view._scrollThumbState?.get("files-list")?.dragging, true);
  hovOldOwner.handlers["on_window_mouse_up:left"]({}, sbHoverDrop.cx);
  assert.equal(sbHoverDrop.view._scrollThumbState?.get("files-list")?.dragging, true,
    "retired hover scrollbar that owned drag 1 must NOT stop remounted drag 2 (R5 F5)");
  // (b) Same-mount repainted wrapper: drag 1 released by replacement wrapper W2, drag 2 started -> delayed W1 release must NOT stop drag 2!
  const hovRepaintW2 = find(sbHoverDrop.render(), "files-list-native-scrollbar");
  hovRepaintW2.handlers["on_window_mouse_up:left"]({}, sbHoverDrop.cx); // ordinary release from replacement wrapper
  assert.equal(sbHoverDrop.view._scrollThumbState?.get("files-list")?.dragging, false,
    "ordinary release from repainted hover wrapper still stops drag 1");
  const hovDrag2Owner = find(sbHoverDrop.render(), "files-list-native-scrollbar");
  hovDrag2Owner.handlers["on_mouse_down:left"]({}, sbHoverDrop.cx);
  assert.equal(sbHoverDrop.view._scrollThumbState?.get("files-list")?.dragging, true);
  hovNewOwner.handlers["on_window_mouse_up:left"]({}, sbHoverDrop.cx); // delayed release from W1 (drag 1 owner!)
  assert.equal(sbHoverDrop.view._scrollThumbState?.get("files-list")?.dragging, true,
    "delayed release from previous drag-1 hover wrapper must NOT stop drag 2 on same mount (R5 F5)");
  hovDrag2Owner.handlers["on_window_mouse_up:left"]({}, sbHoverDrop.cx);
  await sbHoverDrop.close();

  // Abandon A and switch back to B before A's follow marker runs (hover mode).
  env.spaces = [{ id: "space-2", active: true, name: "B", folder: "/B", machine: null, tabs: [{ id: "tab-2", active: true }] }];
  env.panes = [{ pane: "pane-2", tab: "tab-2", cwd: "/B", focused: true }];
  assert.equal(sb.view.root, "/B");
  const frameBSizeInit = sb.render();
  find(frameBSizeInit, "files-list-viewport").handlers.on_size_change({ width: 260, height: 160 }, sb.cx);
  sb.view.hoveredScrollbars?.delete("files-list");
  const ranBeforeDrop = env.ran.length, ovBeforeDrop = env.overlays.length, stoppedBeforeDrop = sb.cx.stopped;
  cachedAList.handlers.on_item_click("files-row-a-only.js", sb.cx);
  cachedAList.handlers.on_item_secondary_click("files-row-a-only.js", {}, sb.cx);
  cachedAVp.handlers.on_hover(true, sb.cx);
  cachedAVp.handlers.on_size_change({ width: 260, height: 22 }, sb.cx);
  assert.equal(env.ran.length, ranBeforeDrop, "dropped cached frame click must not act under /B");
  assert.equal(env.overlays.length, ovBeforeDrop, "dropped cached frame right-click must not open /B/a-only.js menu");
  assert.equal(sb.cx.stopped, stoppedBeforeDrop, "inert secondary click must not stop propagation");
  assert.equal(sb.view.hoveredScrollbars?.has("files-list") ?? false, false, "discarded cached A hover must NOT enable B pill");
  assert.equal(sb.view.treeEdges.viewport, 160, "discarded cached A size callback must NOT mutate B viewport");

  // R2 Finding 4: bind double-press to its intended item (b-only.js at y=6+14=20), ignore stale A wheel/hover/list,
  // do NOT consume press on spacer or unrelated item click, and preserve press across window-mouse-up -> item-click + repaint!
  const frameB = sb.render();
  await clickVirtual(frameB, "files-row-b-only.js", 1);
  assert.equal(Object.values(env.store.get("echo-files.viewers") ?? {}).find(v => v.file.path === "/B/b-only.js")?.preview, true);
  // /B rows: index 0 = top spacer (6pt), index 1 = a.js (28pt, y=6..34), index 2 = b-only.js (28pt, y=34..62)
  const listB = find(frameB, "files-list");
  const bOnlyIdx = Array.from({ length: listB.vlistCount }, (_, i) => listB.vlistKeyFn(i)).indexOf("files-row-b-only.js");
  assert.ok(bOnlyIdx >= 1);
  let bOnlyY = 0;
  for (let i = 0; i < bOnlyIdx; i++) bOnlyY += listB.vlistSizes[i];
  bOnlyY += 10;

  const clickCounts = [];
  const origClickFile = sb.view.clickFile;
  sb.view.clickFile = function (relative, event, c) {
    clickCounts.push([relative, event?.click_count ?? 1]);
    return origClickFile.call(this, relative, event, c);
  };
  find(frameB, "files-list-body").handlers["on_mouse_down:left"]({ click_count: 2, local_position: { x: 20, y: bOnlyY } }, sb.cx);
  vpA1.handlers.on_scroll_wheel({ delta: { y: -40 } }, sb.cx); // stale A viewport wheel!
  vpA1.handlers.on_hover(false, sb.cx); // stale A viewport pointer exit!
  listA1.handlers.on_item_click("files-row-a.js", sb.cx); // stale A list callback!
  listB.handlers.on_item_click("files-spacer-top", sb.cx); // current spacer callback!
  listB.handlers.on_item_click("files-row-a.js", sb.cx); // click on DIFFERENT row a.js must stay count=1 and NOT consume b-only press!
  listB.handlers.on_item_click("files-row-b-only.js", sb.cx);
  sb.view.clickFile = origClickFile;
  assert.deepEqual(clickCounts, [["a.js", 1], ["b-only.js", 2]],
    "double-press bound to b-only.js must not promote a.js and must survive stale A wheel/hover/click, spacer click, and unrelated row click");

  // Also confirm viewer promotion end-to-end when clicking b-only.js directly after stale A wheel + stale A hover exit!
  await clickVirtual(frameB, "files-row-b-only.js", 1);
  assert.equal(Object.values(env.store.get("echo-files.viewers") ?? {}).find(v => v.file.path === "/B/b-only.js")?.preview, true);
  find(frameB, "files-list-body").handlers["on_mouse_down:left"]({ click_count: 2, local_position: { x: 20, y: bOnlyY } }, sb.cx);
  vpA1.handlers.on_scroll_wheel({ delta: { y: -40 } }, sb.cx);
  vpA1.handlers.on_hover(false, sb.cx);
  listB.handlers.on_item_click("files-spacer-top", sb.cx);
  listB.handlers.on_item_click("files-row-b-only.js", sb.cx);
  assert.equal(
    Object.values(env.store.get("echo-files.viewers") ?? {}).find(v => v.file.path === "/B/b-only.js")?.preview,
    false,
    "b-only.js preview tab is kept (preview=false) after stale A wheel/hover and spacer click",
  );

  // Reverse native dispatch ordering (mouse_down -> intervening repaint -> window_mouse_up -> item_click) promotes a.js!
  await clickVirtual(frameB, "files-row-a.js", 1);
  assert.equal(Object.values(env.store.get("echo-files.viewers") ?? {}).find(v => v.file.path === "/B/a.js")?.preview, true);
  const aIdx = Array.from({ length: listB.vlistCount }, (_, i) => listB.vlistKeyFn(i)).indexOf("files-row-a.js");
  let aY = 0;
  for (let i = 0; i < aIdx; i++) aY += listB.vlistSizes[i];
  aY += 10;
  find(frameB, "files-list-body").handlers["on_mouse_down:left"]({ click_count: 2, local_position: { x: 20, y: aY } }, sb.cx);
  const frameBRepaint = sb.render();
  find(frameBRepaint, "files-list-viewport").handlers["on_window_mouse_up:left"]({}, sb.cx);
  find(frameBRepaint, "files-list").handlers.on_item_click("files-row-a.js", sb.cx);
  await env.advanceTimers(0);
  assert.equal(
    Object.values(env.store.get("echo-files.viewers") ?? {}).find(v => v.file.path === "/B/a.js")?.preview,
    false,
    "mouse_down -> repaint -> window_mouse_up -> item_click preserves double-click promotion",
  );

  bodyA1.handlers["on_mouse_down:left"]({ click_count: 2 }, sb.cx); // stale viewport press must be ignored!
  assert.equal(sb.view.treePress, null, "stale A mouse_down does not create treePress");

  // R3 Finding 6: a known double-press on blank space below bottom spacer (local y=130) must NEVER promote a queued file click,
  // including across an intervening repaint!
  const blankCounts = [];
  const origClickBlank = sb.view.clickFile;
  sb.view.clickFile = function (relative, event, c) {
    blankCounts.push([relative, event?.click_count ?? 1]);
    return origClickBlank.call(this, relative, event, c);
  };
  const frameBBlank = sb.render();
  find(frameBBlank, "files-list-body").handlers["on_mouse_down:left"]({ click_count: 2, local_position: { x: 20, y: 130 } }, sb.cx);
  const frameBBlankRepaint = sb.render();
  find(frameBBlankRepaint, "files-list").handlers.on_item_click("files-row-a.js", sb.cx);
  sb.view.clickFile = origClickBlank;
  assert.deepEqual(blankCounts, [["a.js", 1]], "known blank-space press below bottom spacer must NOT promote queued file click");

  // R4 Finding 7 (Low): horizontal body padding gutters (left 6pt, right 10pt in hover mode, and zoomed left gutter)
  // must NOT claim a double press for a file row, while missing-coordinate press still works!
  const gutterCounts = [];
  const origClickGutter = sb.view.clickFile;
  sb.view.clickFile = function (relative, event, c) {
    gutterCounts.push([relative, event?.click_count ?? 1]);
    return origClickGutter.call(this, relative, event, c);
  };
  const frameBGutter = sb.render();
  // Left gutter x=2 < 6 at zoom=1:
  find(frameBGutter, "files-list-body").handlers["on_mouse_down:left"](
    { click_count: 2, local_position: { x: 2, y: 17 }, bounds: { width: 260, height: 160 } }, sb.cx);
  find(frameBGutter, "files-list").handlers.on_item_click("files-row-a.js", sb.cx);
  // Right gutter x=252 >= 250 (260 - 10 hover pad) at zoom=1:
  find(frameBGutter, "files-list-body").handlers["on_mouse_down:left"](
    { click_count: 2, local_position: { x: 252, y: 17 }, bounds: { width: 260, height: 160 } }, sb.cx);
  find(frameBGutter, "files-list").handlers.on_item_click("files-row-a.js", sb.cx);
  // Left gutter at zoom=2 (local x=10 => logical x=5 < 6):
  const prevGutterSettings = env.settings;
  env.settings = { ...prevGutterSettings, zoom: 2 };
  find(frameBGutter, "files-list-body").handlers["on_mouse_down:left"](
    { click_count: 2, local_position: { x: 10, y: 34 }, bounds: { width: 520, height: 320 } }, sb.cx);
  find(frameBGutter, "files-list").handlers.on_item_click("files-row-a.js", sb.cx);
  env.settings = prevGutterSettings;
  // Valid missing-coordinate press fallback still promotes:
  find(frameBGutter, "files-list-body").handlers["on_mouse_down:left"]({ click_count: 2 }, sb.cx);
  find(frameBGutter, "files-list").handlers.on_item_click("files-row-a.js", sb.cx);
  sb.view.clickFile = origClickGutter;
  assert.deepEqual(gutterCounts, [["a.js", 1], ["a.js", 1], ["a.js", 1], ["a.js", 2]],
    "left/right/zoomed horizontal body gutters reject double press while missing-coordinate fallback remains valid (R4 F7)");

  // R3 Mutation E: position-minus-bounds fallback on a scrolled, zoomed list (NO local_position)!
  const prevSettings = env.settings;
  env.settings = { ...prevSettings, zoom: 2 };
  sb.view.treeScroll.content_size = () => ({ width: 260, height: 200 });
  sb.view.treeScroll.viewport_size = () => ({ width: 260, height: 100 });
  sb.view.treeScroll.offset = () => ({ x: 0, y: 28 }); // scrolled 28pt down
  const frameBZoom = sb.render();
  // At scrollY=28 and zoom=2: top spacer=6pt, a.js=6..34pt, b-only.js=34..62pt.
  // position.y=140, bounds.y=100 => localY=40 => 40/2 + 28 = 48pt => hits b-only.js (NOT a.js, which 0/2+28=28 would hit!).
  const posFallbackCounts = [];
  const origClickPos = sb.view.clickFile;
  sb.view.clickFile = function (relative, event, c) {
    posFallbackCounts.push([relative, event?.click_count ?? 1]);
    return origClickPos.call(this, relative, event, c);
  };
  find(frameBZoom, "files-list-body").handlers["on_mouse_down:left"](
    { click_count: 2, position: { x: 40, y: 140 }, bounds: { x: 0, y: 100, width: 520, height: 200 } },
    sb.cx,
  );
  find(frameBZoom, "files-list").handlers.on_item_click("files-row-a.js", sb.cx);
  find(frameBZoom, "files-list").handlers.on_item_click("files-row-b-only.js", sb.cx);
  sb.view.clickFile = origClickPos;
  assert.deepEqual(posFallbackCounts, [["a.js", 1], ["b-only.js", 2]],
    "position-minus-bounds fallback resolves intended item on scrolled, zoomed list without local_position");
  sb.view.treeScroll.content_size = () => ({ width: 0, height: 0 });
  sb.view.treeScroll.viewport_size = () => ({ width: 0, height: 0 });
  sb.view.treeScroll.offset = () => ({ x: 0, y: 0 });
  env.settings = prevSettings;

  // Mutation #8: complete A -> B -> A so placeKey returns to A with a NEW treeSession.
  env.spaces = [{ id: "space-1", active: true, name: "A", folder: "/repo", machine: null, tabs: [{ id: "tab-1", active: true }] }];
  env.panes = [{ pane: "pane-1", tab: "tab-1", cwd: "/repo", focused: true }];
  await sb.pumpLayout();
  await flushMicrotasks(12);
  assert.equal(sb.view.root, "/repo");
  const ranBeforeABA = env.ran.length, ovBeforeABA = env.overlays.length;
  listA1.handlers.on_item_click("files-row-a-only.js", sb.cx);
  listA1.handlers.on_item_secondary_click("files-row-a-only.js", {}, sb.cx);
  assert.equal(env.ran.length, ranBeforeABA, "old session A1 click must stay inert after A->B->A");
  assert.equal(env.overlays.length, ovBeforeABA, "old session A1 right-click must stay inert after A->B->A");

  // R2 Finding 3: refresh removes a-only.js and reorders a.js -> deliver captured callback BEFORE next render AND AFTER render!
  const frameBeforeRemove = sb.render();
  const listBeforeRemove = find(frameBeforeRemove, "files-list");
  repoEntries = [["d", "src"], ["f", "00-new.js"], ["f", "a.js"], ["f", "b.js"]];
  sb.view.refresh(sb.cx, true);
  await flushMicrotasks(12);
  // BEFORE calling sb.render(): read layer updated entries/listingVersion, treeMotion.rows is still from prior frame!
  const ovPreRender = env.overlays.length, stoppedPreRender = sb.cx.stopped;
  listBeforeRemove.handlers.on_item_secondary_click("files-row-a-only.js", {}, sb.cx);
  assert.equal(env.overlays.length, ovPreRender, "pre-render stale callback must NOT open menu for removed a-only.js");
  assert.equal(sb.cx.stopped, stoppedPreRender, "pre-render rejected callback must NOT stop propagation");
  // Queued click on reordered still-live a.js MUST succeed even BEFORE repaint!
  listBeforeRemove.handlers.on_item_secondary_click("files-row-a.js", {}, sb.cx);
  assert.equal(env.overlays.length, ovPreRender + 1, "reordered live row a.js remains actionable pre-render");
  assert.equal(env.overlays.at(-1).props.target.path, "/repo/a.js");
  assert.equal(sb.cx.stopped, stoppedPreRender + 1);

  // Now render once and verify the exact same behavior AFTER repaint too.
  sb.render();
  const ovPostRender = env.overlays.length, stoppedPostRender = sb.cx.stopped;
  listBeforeRemove.handlers.on_item_secondary_click("files-row-a-only.js", {}, sb.cx);
  assert.equal(env.overlays.length, ovPostRender, "post-render stale callback must not open menu for departing a-only.js");
  assert.equal(sb.cx.stopped, stoppedPostRender);
  listBeforeRemove.handlers.on_item_secondary_click("files-row-a.js", {}, sb.cx);
  assert.equal(env.overlays.length, ovPostRender + 1, "reordered live row stays actionable post-render");
  assert.equal(env.overlays.at(-1).props.target.path, "/repo/a.js");

  // R3 Mutation A: same-name file-to-directory replacement must reject captured file click & secondary menu BEFORE repaint!
  repoEntries = [["d", "src"], ["f", "swap"], ["f", "a.js"]];
  sb.view.refresh(sb.cx, true);
  await flushMicrotasks(12);
  const listBeforeSwap = find(sb.render(), "files-list");
  repoEntries = [["d", "src"], ["d", "swap"], ["f", "a.js"]]; // file "swap" replaced by directory "swap"
  sb.view.refresh(sb.cx, true);
  await flushMicrotasks(12);
  const ranBeforeSwap = env.ran.length, ovBeforeSwap = env.overlays.length, stopBeforeSwap = sb.cx.stopped;
  listBeforeSwap.handlers.on_item_click("files-row-swap", sb.cx);
  listBeforeSwap.handlers.on_item_secondary_click("files-row-swap", {}, sb.cx);
  assert.equal(env.ran.length, ranBeforeSwap, "pre-repaint file-to-dir swap rejects stale file click");
  assert.equal(env.overlays.length, ovBeforeSwap, "pre-repaint file-to-dir swap rejects stale file secondary click");
  assert.equal(sb.cx.stopped, stopBeforeSwap, "rejected file-to-dir swap must not stop propagation");
  assert.equal(sb.view.folders.has("swap"), false, "stale file click must not toggle replacement directory");

  // R3 Mutation B: hiding an ancestor dotfolder rejects its child's captured click & secondary action BEFORE repaint!
  repoEntries = [["d", ".secret-dir"], ["f", "a.js"]];
  dirListings["/repo/.secret-dir"] = [["f", "child.js"]];
  sb.view.showHidden = true;
  sb.view.refresh(sb.cx, true);
  await flushMicrotasks(12);
  sb.view.toggleFolder(".secret-dir", sb.cx);
  await flushMicrotasks(12);
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(250);
  const listWithDotChild = find(sb.render(), "files-list");
  assert.ok(listWithDotChild.vlistCount >= 4);
  sb.view.toggleHidden(sb.cx); // hides .secret-dir WITHOUT calling sb.render()!
  const ranBeforeHideDot = env.ran.length, ovBeforeHideDot = env.overlays.length, stopBeforeHideDot = sb.cx.stopped;
  listWithDotChild.handlers.on_item_click("files-row-.secret-dir/child.js", sb.cx);
  listWithDotChild.handlers.on_item_secondary_click("files-row-.secret-dir/child.js", {}, sb.cx);
  assert.equal(env.ran.length, ranBeforeHideDot, "pre-repaint hidden ancestor rejects child primary click");
  assert.equal(env.overlays.length, ovBeforeHideDot, "pre-repaint hidden ancestor rejects child secondary click");
  assert.equal(sb.cx.stopped, stopBeforeHideDot, "rejected hidden-ancestor secondary click must not stop propagation");

  await sb.close();
});

test("Files revealed-prefix disclosure keeps 160pt viewport O(viewport), avoids nested close AND reopen jumps, blocks ghost clicks, preserves faded deletion spacers, and composes refresh opacity", async () => {
  let bigChildren = Array.from({ length: 500 }, (_, i) => ["f", `child-${String(i).padStart(3, "0")}.js`]);
  let parentChildren = [["d", "Child500"], ["d", "Child50"], ["d", "a"], ["d", "b"], ["f", "faded.js"]];
  const dirListings = {
    "/repo": [["d", "Big"], ["d", "Parent"], ["f", "Next.txt"]],
    "/repo/Parent/Child500": Array.from({ length: 500 }, (_, i) => ["f", `n-${String(i).padStart(3, "0")}.js`]),
    "/repo/Parent/Child50": Array.from({ length: 50 }, (_, i) => ["f", `e-${String(i).padStart(2, "0")}.js`]),
    "/repo/Parent/a": [["f", "index.js"]],
    "/repo/Parent/b": [["f", "index.js"]],
  };
  let bigReads = 0;
  const env = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") {
        const target = args.at(-1);
        if (target === "/repo/Big") {
          bigReads++;
          return makeListing("/repo/Big", bigChildren);
        }
        if (target === "/repo/Parent") return makeListing("/repo/Parent", parentChildren);
        return makeListing(target, dirListings[target] ?? []);
      }
      return ok("");
    },
  });
  const sb = await env.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);

  // R1 Finding 2: open 500-child Big -> verify 160pt viewport range NEVER builds 500 rows across seed, mid-open, close, reversal!
  find(sb.render(), "files-list").handlers.on_item_click("files-row-Big", sb.cx);
  await flushMicrotasks(12);
  assert.equal(bigReads, 1);

  const checkViewportBound = (frame, label) => {
    const list = find(frame, "files-list");
    assertValidVlist(list, label);
    const range = viewportRangeFor(list.vlistSizes, 160, 0);
    const built = list.vlistRender(range);
    assert.ok(built.length <= 10, `${label}: 160pt viewport must build <=10 items, got ${built.length}`);
    assertZeroEventHandlers(built, label);
    return { list, built, totalHeight: sumSizes(list.vlistSizes) };
  };

  const seed = checkViewportBound(sb.render(), "Big opening seed");
  assert.equal(seed.list.vlistCount, 5, "seed emits 0 unrevealed children (top + Big + Parent + Next + bottom)");

  await sb.pumpLayout();
  await env.advanceTimers(25);
  const midOpen = checkViewportBound(sb.render(), "Big mid-open 25ms");
  assert.ok(midOpen.totalHeight > seed.totalHeight && midOpen.totalHeight < 500 * 26,
    `mid-open total height should be intermediate, got ${midOpen.totalHeight}`);
  assert.equal(midOpen.list.vlistSizes[2], 26, "revealed children keep normal full 26pt pitch");

  // R1 Finding 12: remove child-000.js while Big is mid-open -> departing wrapper must inherit enclosing disclosure opacity!
  bigChildren = bigChildren.slice(1);
  sb.view.refresh(sb.cx, true);
  await flushMicrotasks(12);
  const fadeInsideFrame = sb.render();
  const fadeInsideList = find(fadeInsideFrame, "files-list");
  assertValidVlist(fadeInsideList, "refresh fade inside opening disclosure");
  const firstChildNode = fadeInsideList.vlistRender({ start: 2, end: 3 })[0];
  assert.ok(find(firstChildNode, "file-refresh-Big/child-000.js"), "refresh fade wraps departing child");
  assert.ok(firstChildNode.styles.opacity?.[0] < 0.99, `outer wrapper must apply enclosing disclosure opacity, got ${firstChildNode.styles.opacity}`);
  assertZeroEventHandlers([firstChildNode], "refresh fade inside disclosure");

  // R1 Finding 4 + Mutation #7: open -> close reversal with 48 ms delay BEFORE prime must NOT jump back to earlier height!
  const beforeCloseH = sumSizes(find(sb.render(), "files-list").vlistSizes);
  find(sb.render(), "files-list").handlers.on_item_click("files-row-Big", sb.cx);
  const closeAtClick = checkViewportBound(sb.render(), "open->close reversal at 0ms");
  assert.ok(Math.abs(closeAtClick.totalHeight - beforeCloseH) < 1,
    `open->close must start at current height ${beforeCloseH}, got ${closeAtClick.totalHeight}`);
  env.now += 48;
  const beforePrimeH = sumSizes(find(sb.render(), "files-list").vlistSizes);
  assert.ok(beforePrimeH < closeAtClick.totalHeight, "height decreases during 48ms before prime");
  await sb.pumpLayout();
  const afterPrimeH = sumSizes(find(sb.render(), "files-list").vlistSizes);
  assert.ok(afterPrimeH <= beforePrimeH + 0.001, `delayed prime must not jump height backward (${beforePrimeH} -> ${afterPrimeH})`);

  // Close -> open reversal with 48 ms delay before prime: must monotonically increase and reuse cached listing!
  const readsBeforeReopen = bigReads;
  find(sb.render(), "files-list").handlers.on_item_click("files-row-Big", sb.cx);
  await flushMicrotasks(8);
  assert.equal(bigReads, readsBeforeReopen, "reopen reuses cached listing");
  const reopenStartH = sumSizes(find(sb.render(), "files-list").vlistSizes);
  env.now += 48;
  const reopenBeforePrimeH = sumSizes(find(sb.render(), "files-list").vlistSizes);
  assert.ok(reopenBeforePrimeH > reopenStartH, "height increases during 48ms before reopen prime");
  await sb.pumpLayout();
  const reopenAfterPrimeH = sumSizes(find(sb.render(), "files-list").vlistSizes);
  assert.ok(reopenAfterPrimeH >= reopenBeforePrimeH - 0.001,
    `delayed reopen prime must not jump backward (${reopenBeforePrimeH} -> ${reopenAfterPrimeH})`);
  await env.advanceTimers(200);
  assert.equal(sb.view.disclosures.size, 0);

  // Coalesced reversal: settled open -> close -> reopen BEFORE render must stay full height (no snap to 0!).
  const settledBigH = sumSizes(find(sb.render(), "files-list").vlistSizes);
  sb.view.toggleFolder("Big", sb.cx);
  sb.view.toggleFolder("Big", sb.cx);
  const afterCoalescedH = sumSizes(find(sb.render(), "files-list").vlistSizes);
  assert.equal(afterCoalescedH, settledBigH, "coalesced close->reopen before render must keep full height");
  assert.equal(sb.view.disclosures.size, 0);

  // Close Big cleanly before nested tests.
  env.store.set("echo.system", { reduceMotion: true });
  sb.view.toggleFolder("Big", sb.cx);
  sb.render();
  env.store.set("echo.system", { reduceMotion: false });
  sb.render();

  // R2 Finding 2 + Surviving Mutation #3 + R1 Mutation #4:
  // Open Parent, a, b so duplicate basenames (a/index.js & b/index.js) exist under Parent.
  find(sb.render(), "files-list").handlers.on_item_click("files-row-Parent", sb.cx);
  await flushMicrotasks(12);
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(220);
  for (const sub of ["Parent/a", "Parent/b"]) {
    sb.view.toggleFolder(sub, sb.cx);
    await flushMicrotasks(12);
    sb.render();
    await sb.pumpLayout();
    await env.advanceTimers(220);
  }
  // 1) Start opening Parent/Child500 (500 children), advance 25 ms, close Parent, advance 30 ms, REOPEN Parent!
  // Assert height continuity at BOTH clicks (zero jump on parent-close AND zero 8,851pt jump on parent-reopen)!
  sb.view.toggleFolder("Parent/Child500", sb.cx);
  await flushMicrotasks(12);
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(25);
  const nestedOpenBefore = sumSizes(find(sb.render(), "files-list").vlistSizes);
  sb.view.toggleFolder("Parent", sb.cx);
  const nestedOpenAfterList = find(sb.render(), "files-list");
  const nestedGhostKeys = assertValidVlist(nestedOpenAfterList, "nested close during child open (includes a/index.js & b/index.js ghosts)");
  const nestedOpenAfter = sumSizes(nestedOpenAfterList.vlistSizes);
  assert.ok(Math.abs(nestedOpenAfter - nestedOpenBefore) < 1,
    `closing parent during nested open must not jump height (${nestedOpenBefore} -> ${nestedOpenAfter})`);

  // Surviving Mutation #3: dispatching primary AND secondary click on an actual closing ghost key must be completely inert!
  const ghostKey = nestedGhostKeys.find(k => k.startsWith("files-ghost-"));
  assert.ok(ghostKey, "closing Parent emits files-ghost-* keys");
  const ranBeforeGhost = env.ran.length, ovBeforeGhost = env.overlays.length, stopBeforeGhost = sb.cx.stopped;
  nestedOpenAfterList.handlers.on_item_click(ghostKey, sb.cx);
  nestedOpenAfterList.handlers.on_item_secondary_click(ghostKey, {}, sb.cx);
  assert.equal(env.ran.length, ranBeforeGhost, "ghost primary click must be inert");
  assert.equal(env.overlays.length, ovBeforeGhost, "ghost secondary click must not open a menu");
  assert.equal(sb.cx.stopped, stopBeforeGhost, "ghost secondary click must not stop propagation");

  // Advance 30 ms into Parent close, then click Parent to reopen -> height must stay continuous (no 8,851pt jump!).
  await sb.pumpLayout();
  await env.advanceTimers(30);
  const beforeParentReopen = sumSizes(find(sb.render(), "files-list").vlistSizes);
  sb.view.toggleFolder("Parent", sb.cx);
  await flushMicrotasks(8);
  const reopenCheck = checkViewportBound(sb.render(), "nested child-open -> parent-close -> parent-reopen");
  assert.ok(Math.abs(reopenCheck.totalHeight - beforeParentReopen) < 1,
    `reopening parent after interrupting nested child disclosure must stay continuous (${beforeParentReopen} -> ${reopenCheck.totalHeight})`);
  await sb.pumpLayout();
  await env.advanceTimers(220);
  const settledNestedReopenH = sumSizes(find(sb.render(), "files-list").vlistSizes);
  assert.ok(settledNestedReopenH > 13000, `reopened Parent with Child500 settles to full height, got ${settledNestedReopenH}`);

  // 2) R3 Finding 1 (High): open Parent + Child500 (500 children) to completion, start closing Child500, wait 40 ms,
  // close Parent, wait 30 ms, REOPEN Parent -> continuity at BOTH clicks (NO 13,539pt drop!), zero duplicate keys,
  // inert surplus ghosts, triple reversal continuity, and final settled closed-child height!
  env.store.set("echo.system", { reduceMotion: false });
  sb.render();
  sb.view.toggleFolder("Parent/Child500", sb.cx); // start closing Child500
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(40);
  const childExitBeforeParentClose = sumSizes(find(sb.render(), "files-list").vlistSizes);
  assert.ok(childExitBeforeParentClose > 12000, `Child500 still mostly visible 40ms into exit (${childExitBeforeParentClose})`);

  sb.view.toggleFolder("Parent", sb.cx); // close Parent during Child500 exit
  const parentCloseDuringChildExitList = find(sb.render(), "files-list");
  assertValidVlist(parentCloseDuringChildExitList, "parent close during Child500 exit");
  const parentCloseDuringChildExitH = sumSizes(parentCloseDuringChildExitList.vlistSizes);
  assert.ok(Math.abs(parentCloseDuringChildExitH - childExitBeforeParentClose) < 1,
    `closing parent during Child500 exit preserves height (${childExitBeforeParentClose} -> ${parentCloseDuringChildExitH})`);
  await sb.pumpLayout();
  await env.advanceTimers(30);
  const beforeReopenDuringChildExit = sumSizes(find(sb.render(), "files-list").vlistSizes);
  assert.ok(beforeReopenDuringChildExit > 12000, `Parent still >12,000pt 30ms into close (${beforeReopenDuringChildExit})`);

  // Click Parent to reopen while Child500 is now logically closed!
  sb.view.toggleFolder("Parent", sb.cx);
  await flushMicrotasks(8);
  const reopenChildExitCheck = checkViewportBound(sb.render(), "R3 F1: child-exit -> parent-close -> parent-reopen");
  assert.ok(Math.abs(reopenChildExitCheck.totalHeight - beforeReopenDuringChildExit) < 1,
    `reopening parent during child exit must NOT drop 13,539pt (${beforeReopenDuringChildExit} -> ${reopenChildExitCheck.totalHeight})`);
  const surplusKeys = assertValidVlist(reopenChildExitCheck.list, "reopen with surplus closing grandchildren");
  const surplusGhostKey = surplusKeys.find(k => k.startsWith("files-ghost-") && k.includes("Parent/Child500/"));
  assert.ok(surplusGhostKey, "reopen keeps visible grandchildren as inert fading surplus ghosts");
  const ranSurplus = env.ran.length, ovSurplus = env.overlays.length, stopSurplus = sb.cx.stopped;
  reopenChildExitCheck.list.handlers.on_item_click(surplusGhostKey, sb.cx);
  reopenChildExitCheck.list.handlers.on_item_secondary_click(surplusGhostKey, {}, sb.cx);
  assert.equal(env.ran.length, ranSurplus, "surplus ghost primary click is inert");
  assert.equal(env.overlays.length, ovSurplus, "surplus ghost secondary click is inert");
  assert.equal(sb.cx.stopped, stopSurplus, "surplus ghost secondary click does not stop propagation");

  // Triple reversal + R5 Finding 3 (immediate second reopen) + R5 Mutation 5 (surplus-specific opacity on 3rd click):
  await sb.pumpLayout();
  await env.advanceTimers(30);
  const midSurplusList = find(sb.render(), "files-list");
  const midSurplusH = sumSizes(midSurplusList.vlistSizes);
  const midSurplusKeys = assertValidVlist(midSurplusList, "mid surplus before 3rd click");
  assert.ok(midSurplusH < beforeReopenDuringChildExit && midSurplusH > 1000, `surplus shrinks smoothly (${midSurplusH})`);
  const midSurplusGhostIdx = midSurplusKeys.findIndex(k => k.endsWith("-Parent/Child500/n-000.js"));
  assert.ok(midSurplusGhostIdx >= 0);
  const surplusOpBeforeThirdClick = midSurplusList.vlistRender({ start: midSurplusGhostIdx, end: midSurplusGhostIdx + 1 })[0].styles.opacity?.[0] ?? 1;
  assert.ok(surplusOpBeforeThirdClick > 0.05 && surplusOpBeforeThirdClick < 0.9,
    `surplus ghost mid-fade opacity before 3rd click (${surplusOpBeforeThirdClick})`);

  sb.view.toggleFolder("Parent", sb.cx); // 3rd click: close Parent again mid-reopen!
  const tripleCloseList = find(sb.render(), "files-list");
  const tripleCloseH = sumSizes(tripleCloseList.vlistSizes);
  const tripleCloseKeys = assertValidVlist(tripleCloseList, "R5 F3 & Mut 5: 3rd click close seed");
  assert.ok(Math.abs(tripleCloseH - midSurplusH) < 1,
    `triple reversal closing Parent mid-reopen stays continuous (${midSurplusH} -> ${tripleCloseH})`);
  const postThirdGhostIdx = tripleCloseKeys.findIndex(k => k.endsWith("-Parent/Child500/n-000.js"));
  assert.ok(postThirdGhostIdx >= 0);
  const surplusOpAfterThirdClick = tripleCloseList.vlistRender({ start: postThirdGhostIdx, end: postThirdGhostIdx + 1 })[0].styles.opacity?.[0] ?? 1;
  assert.ok(Math.abs(surplusOpAfterThirdClick - surplusOpBeforeThirdClick) < 0.005,
    `3rd click self-snapshot preserves surplus grandchild opacity (${surplusOpBeforeThirdClick} -> ${surplusOpAfterThirdClick}) (R5 Mut 5)`);

  // R5 Finding 3 (High): immediate second reopen of rendered close seed MUST keep ~7,926pt (NOT drop to 91pt)!
  sb.view.toggleFolder("Parent", sb.cx);
  const secondReopenList = find(sb.render(), "files-list");
  const secondReopenH = sumSizes(secondReopenList.vlistSizes);
  assertValidVlist(secondReopenList, "R5 F3: immediate second reopen first frame");
  assert.ok(Math.abs(secondReopenH - tripleCloseH) < 1,
    `immediate second reopen must NOT drop shrinking surplus snapshot (${tripleCloseH} -> ${secondReopenH}) (R5 F3)`);

  // R12 Finding 1 (High): reopening a dirty closing child while its parent is still opening must NOT drop
  // the child's outgoingGhost snapshot slots (11,359.08 -> 118.82pt) in either coalesced or repainted reads!
  for (const cfg of [
    { count: 499, closeWait: 80, coalesced: true, shrink: false },
    { count: 499, closeWait: 80, coalesced: false, shrink: false },
    { count: 499, closeWait: 30, coalesced: true, shrink: false },
    { count: 499, closeWait: 110, coalesced: true, shrink: false },
    { count: 30, closeWait: 80, coalesced: true, shrink: false },
    { count: 30, closeWait: 80, coalesced: false, shrink: false },
    { count: 30, closeWait: 80, coalesced: true, shrink: true },
  ]) {
    let r12R = Array.from({ length: cfg.count }, (_, i) => ["f", `x${i}`]);
    const r12Env = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") {
          const dir = args.at(-1);
          if (dir === "/repo") return makeListing("/repo", [["d", "p"], ["f", "after"]]);
          if (dir === "/repo/p") return makeListing("/repo/p", [["d", "r"], ["f", "n"]]);
          if (dir === "/repo/p/r") return makeListing("/repo/p/r", r12R);
        }
        return ok("");
      },
    });
    const sbR12 = await r12Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    r12Env.store.set("echo.system", { reduceMotion: false });
    sbR12.render();
    sbR12.view.toggleFolder("p", sbR12.cx);
    await flushMicrotasks(12);
    sbR12.render();
    await sbR12.pumpLayout();
    await r12Env.advanceTimers(60);

    sbR12.view.toggleFolder("p/r", sbR12.cx);
    await flushMicrotasks(12);
    sbR12.render();
    await sbR12.pumpLayout();
    await r12Env.advanceTimers(60);

    sbR12.view.toggleFolder("p/r", sbR12.cx); // start closing p/r while p is still opening
    sbR12.render();
    await sbR12.pumpLayout();
    await r12Env.advanceTimers(25);

    // Dirty the closed child's cached listing mid-close and trigger a refresh.
    r12R = cfg.shrink ? [["f", "x0"]] : [...r12R, ["f", "foo"]];
    sbR12.view.refresh(sbR12.cx, true);
    await flushMicrotasks(12);
    sbR12.render();
    await sbR12.pumpLayout();
    await r12Env.advanceTimers(cfg.closeWait - 25);

    const tag = `R12 F1(${cfg.count},${cfg.closeWait},${cfg.coalesced},${cfg.shrink ? "shrink" : "add"})`;
    const yOfR12 = (list, keys, target) => {
      const idx = keys.indexOf(target);
      assert.ok(idx >= 0, `${tag} expected ${target}`);
      let y = 0;
      for (let i = 0; i < idx; i++) y += list.vlistSizes[i];
      return y;
    };
    const preR12List = find(sbR12.render(), "files-list");
    const preR12Keys = assertValidVlist(preR12List, `${tag} pre-reopen`);
    const preR12H = sumSizes(preR12List.vlistSizes);
    const preR12NY = yOfR12(preR12List, preR12Keys, "files-row-p/n");
    const preR12Count = preR12List.vlistCount;

    sbR12.view.toggleFolder("p/r", sbR12.cx);
    if (!cfg.coalesced) {
      const midR12List = find(sbR12.render(), "files-list");
      const midR12Keys = assertValidVlist(midR12List, `${tag} mid-click`);
      const midR12H = sumSizes(midR12List.vlistSizes);
      const midR12NY = yOfR12(midR12List, midR12Keys, "files-row-p/n");
      assert.ok(Math.abs(midR12H - preR12H) < 0.5,
        `${tag} repainted click preserves height (${preR12H} -> ${midR12H})`);
      assert.ok(Math.abs(midR12NY - preR12NY) < 0.5,
        `${tag} repainted click keeps p/n pinned (${preR12NY} -> ${midR12NY})`);
      await sbR12.pumpLayout();
    }
    await flushMicrotasks(12);
    const postR12List = find(sbR12.render(), "files-list");
    const postR12Keys = assertValidVlist(postR12List, `${tag} post-read`);
    const postR12H = sumSizes(postR12List.vlistSizes);
    const postR12NY = yOfR12(postR12List, postR12Keys, "files-row-p/n");
    assert.ok(Math.abs(postR12H - preR12H) < 0.5,
      `${tag} post-read must NOT drop outgoing snapshot (${preR12H} -> ${postR12H})`);
    assert.ok(Math.abs(postR12NY - preR12NY) < 0.5,
      `${tag} p/n top stays pinned (${preR12NY} -> ${postR12NY})`);
    if (cfg.coalesced) {
      assert.ok(postR12List.vlistCount >= preR12Count,
        `${tag} retains slot count (${preR12Count} -> ${postR12List.vlistCount})`);
      if (cfg.shrink) {
        const ghostKeys = postR12Keys.filter(k => k.startsWith("files-ghost-"));
        assert.ok(ghostKeys.length >= 20, `${tag} retains shrinking outgoing ghosts (got ${ghostKeys.length})`);
        const opened = [];
        const origOpen = sbR12.view.openFile;
        sbR12.view.openFile = (f) => opened.push(f.path);
        const ov0 = r12Env.overlays.length, stop0 = sbR12.cx.stopped;
        postR12List.handlers.on_item_click(ghostKeys[0], sbR12.cx);
        postR12List.handlers.on_item_secondary_click(ghostKeys[0], {}, sbR12.cx);
        assert.equal(opened.length, 0, `${tag} remaining outgoing ghost primary click is inert`);
        assert.equal(r12Env.overlays.length, ov0, `${tag} remaining outgoing ghost secondary click is inert`);
        assert.equal(sbR12.cx.stopped, stop0, `${tag} remaining outgoing ghost secondary click does not stop propagation`);
        postR12List.handlers.on_item_click("files-row-p/r/x0", sbR12.cx);
        sbR12.view.openFile = origOpen;
        assert.deepEqual(opened, ["/repo/p/r/x0"], `${tag} surviving live child x0 remains actionable`);
      }
    }

    await sbR12.pumpLayout();
    await r12Env.advanceTimers(10);
    const nextR12List = find(sbR12.render(), "files-list");
    assertValidVlist(nextR12List, `${tag} +10ms`);
    if (!cfg.shrink) {
      assert.ok(sumSizes(nextR12List.vlistSizes) >= preR12H - 1,
        `${tag} grows monotonically after reopen`);
    }
    await r12Env.advanceTimers(400);
    const settledR12List = find(sbR12.render(), "files-list");
    assertValidVlist(settledR12List, `${tag} settled`);
    const finalChildCount = cfg.shrink ? 1 : cfg.count + 1;
    assert.equal(sumSizes(settledR12List.vlistSizes), 5 + (finalChildCount + 4) * 26 + 2);
    await sbR12.close();
  }

  // R11 Finding 1 (Medium): repeated Show Hidden reversals with nested open folder must NOT swap
  // click ownership from the live actionable row to a fading surplus copy!
  for (const totalFiles of [65, 499]) {
    const qFiles = [
      ["d", "sub"],
      ...Array.from({ length: totalFiles }, (_, i) => ["f", i % 3 === 0 ? `.q${i}` : `q${i}`]),
    ];
    const subFiles = Array.from({ length: 30 }, (_, i) => ["f", `sub${i}`]);
    const r11f1Env = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") {
          const dir = args.at(-1);
          if (dir === "/repo") return makeListing("/repo", [["d", "q"], ["f", "after"]]);
          if (dir === "/repo/q") return makeListing("/repo/q", qFiles);
          if (dir === "/repo/q/sub") return makeListing("/repo/q/sub", subFiles);
        }
        return ok("");
      },
    });
    const sbR11F1 = await r11f1Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    r11f1Env.store.set("echo.system", { reduceMotion: false });
    sbR11F1.render();
    sbR11F1.view.toggleFolder("q", sbR11F1.cx);
    await flushMicrotasks(12);
    sbR11F1.render();
    await sbR11F1.pumpLayout();
    await r11f1Env.advanceTimers(42);

    find(sbR11F1.render(), "files-hidden").handlers.on_click({}, sbR11F1.cx); // show hidden
    sbR11F1.render();
    await sbR11F1.pumpLayout();
    await r11f1Env.advanceTimers(54);

    sbR11F1.view.toggleFolder("q/sub", sbR11F1.cx);
    await flushMicrotasks(12);
    sbR11F1.render();
    await sbR11F1.pumpLayout();
    await r11f1Env.advanceTimers(77);

    find(sbR11F1.render(), "files-hidden").handlers.on_click({}, sbR11F1.cx); // hide
    sbR11F1.render();
    await sbR11F1.pumpLayout();
    await r11f1Env.advanceTimers(61);

    find(sbR11F1.render(), "files-hidden").handlers.on_click({}, sbR11F1.cx); // show
    sbR11F1.render();
    await sbR11F1.pumpLayout();
    await r11f1Env.advanceTimers(17);

    const inspectSub5 = (list, keys) => {
      const out = [];
      let y = 0;
      for (let i = 0; i < keys.length; i++) {
        const h = list.vlistSizes[i];
        if (keys[i] === "files-row-q/sub/sub5" || keys[i].endsWith("-q/sub/sub5")) {
          const node = list.vlistRender({ start: i, end: i + 1 })[0];
          out.push({ key: keys[i], idx: i, y, h, op: node.styles.opacity?.[0] ?? 1 });
        }
        y += h;
      }
      return out;
    };
    const preFrame = sbR11F1.render();
    const preList = find(preFrame, "files-list");
    const preKeys = assertValidVlist(preList, `R11 F1(${totalFiles}) pre-hide`);
    const preH = sumSizes(preList.vlistSizes);
    const preCopies = inspectSub5(preList, preKeys);
    const preLive = preCopies.find(c => c.key === "files-row-q/sub/sub5");
    const preGhost = preCopies.find(c => c.key !== "files-row-q/sub/sub5");
    assert.ok(preLive && preGhost, `R11 F1(${totalFiles}) pre-hide has both live and fading copies`);

    // Verify pre-hide primary & secondary actions work on live copy and are inert on ghost copy.
    const openedPre = [];
    const origOpen = sbR11F1.view.openFile;
    sbR11F1.view.openFile = (f) => openedPre.push(f.path);
    const preOv0 = r11f1Env.overlays.length, preStop0 = sbR11F1.cx.stopped;
    preList.handlers.on_item_click(preLive.key, sbR11F1.cx);
    preList.handlers.on_item_secondary_click(preLive.key, {}, sbR11F1.cx);
    assert.deepEqual(openedPre, ["/repo/q/sub/sub5"], `R11 F1(${totalFiles}) pre-hide live primary click opens file`);
    assert.equal(r11f1Env.overlays.length, preOv0 + 1, `R11 F1(${totalFiles}) pre-hide live secondary click opens menu`);
    assert.equal(sbR11F1.cx.stopped, preStop0 + 1, `R11 F1(${totalFiles}) pre-hide live secondary click stops propagation`);
    const preOv1 = r11f1Env.overlays.length, preStop1 = sbR11F1.cx.stopped;
    preList.handlers.on_item_click(preGhost.key, sbR11F1.cx);
    preList.handlers.on_item_secondary_click(preGhost.key, {}, sbR11F1.cx);
    assert.equal(openedPre.length, 1, `R11 F1(${totalFiles}) pre-hide ghost primary click is inert`);
    assert.equal(r11f1Env.overlays.length, preOv1, `R11 F1(${totalFiles}) pre-hide ghost secondary click is inert`);
    assert.equal(sbR11F1.cx.stopped, preStop1, `R11 F1(${totalFiles}) pre-hide ghost secondary click does not stop propagation`);

    // Hide again at the exact same timestamp: live copy MUST keep top, height, opacity and click ownership!
    find(preFrame, "files-hidden").handlers.on_click({}, sbR11F1.cx);
    const postList = find(sbR11F1.render(), "files-list");
    const postKeys = assertValidVlist(postList, `R11 F1(${totalFiles}) post-hide`);
    const postH = sumSizes(postList.vlistSizes);
    assert.ok(Math.abs(postH - preH) < 0.5, `R11 F1(${totalFiles}) total height holds across hide (${preH} -> ${postH})`);
    const postCopies = inspectSub5(postList, postKeys);
    const postLive = postCopies.find(c => c.key === "files-row-q/sub/sub5");
    const postGhost = postCopies.find(c => c.key !== "files-row-q/sub/sub5");
    assert.ok(postLive && postGhost, `R11 F1(${totalFiles}) post-hide retains both copies`);
    assert.ok(Math.abs(postLive.y - preLive.y) < 0.01,
      `R11 F1(${totalFiles}) live key top must NOT jump to ghost (${preLive.y} -> ${postLive.y})`);
    assert.equal(postLive.h, preLive.h, `R11 F1(${totalFiles}) live key height preserved`);
    assert.ok(Math.abs(postLive.op - preLive.op) < 0.001,
      `R11 F1(${totalFiles}) live key opacity preserved (${preLive.op} -> ${postLive.op})`);
    assert.ok(Math.abs(postGhost.y - preGhost.y) < 0.01,
      `R11 F1(${totalFiles}) ghost copy stays at lower top (${preGhost.y} -> ${postGhost.y})`);
    assert.ok(Math.abs(postGhost.op - preGhost.op) < 0.001,
      `R11 F1(${totalFiles}) ghost copy opacity preserved (${preGhost.op} -> ${postGhost.op})`);

    const openedPost = [];
    sbR11F1.view.openFile = (f) => openedPost.push(f.path);
    const postOv0 = r11f1Env.overlays.length, postStop0 = sbR11F1.cx.stopped;
    postList.handlers.on_item_click(postLive.key, sbR11F1.cx);
    postList.handlers.on_item_secondary_click(postLive.key, {}, sbR11F1.cx);
    assert.deepEqual(openedPost, ["/repo/q/sub/sub5"], `R11 F1(${totalFiles}) post-hide live primary click opens file`);
    assert.equal(r11f1Env.overlays.length, postOv0 + 1, `R11 F1(${totalFiles}) post-hide live secondary click opens menu`);
    assert.equal(sbR11F1.cx.stopped, postStop0 + 1, `R11 F1(${totalFiles}) post-hide live secondary click stops propagation`);
    const postOv1 = r11f1Env.overlays.length, postStop1 = sbR11F1.cx.stopped;
    postList.handlers.on_item_click(postGhost.key, sbR11F1.cx);
    postList.handlers.on_item_secondary_click(postGhost.key, {}, sbR11F1.cx);
    sbR11F1.view.openFile = origOpen;
    assert.equal(openedPost.length, 1, `R11 F1(${totalFiles}) post-hide ghost primary click remains inert`);
    assert.equal(r11f1Env.overlays.length, postOv1, `R11 F1(${totalFiles}) post-hide ghost secondary click remains inert`);
    assert.equal(sbR11F1.cx.stopped, postStop1, `R11 F1(${totalFiles}) post-hide ghost secondary click does not stop propagation`);

    await sbR11F1.pumpLayout();
    await r11f1Env.advanceTimers(400);
    assertValidVlist(find(sbR11F1.render(), "files-list"), `R11 F1(${totalFiles}) settled`);
    await sbR11F1.close();
  }
  await sb.pumpLayout();
  await env.advanceTimers(250);
  const settledClosedChildKeys = assertValidVlist(find(sb.render(), "files-list"), "settled reopen after child exit");
  assert.ok(!settledClosedChildKeys.some(k => k.includes("Parent/Child500/")), "settled reopen leaves Child500 closed");
  assert.ok(settledClosedChildKeys.includes("files-row-Parent/Child500"), "Child500 folder row itself remains visible");
  assert.equal(sb.view.disclosures.size, 0);

  // Also keep the Child50 exit -> Parent close settle check.
  env.store.set("echo.system", { reduceMotion: true });
  sb.view.toggleFolder("Parent/Child50", sb.cx);
  await flushMicrotasks(12);
  sb.render();
  env.store.set("echo.system", { reduceMotion: false });
  sb.render();

  sb.view.toggleFolder("Parent/Child50", sb.cx);
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(40);
  const nestedExitBefore = sumSizes(find(sb.render(), "files-list").vlistSizes);
  sb.view.toggleFolder("Parent", sb.cx);
  const nestedExitAfterList = find(sb.render(), "files-list");
  assertValidVlist(nestedExitAfterList, "nested close during child exit");
  const nestedExitAfter = sumSizes(nestedExitAfterList.vlistSizes);
  assert.ok(Math.abs(nestedExitAfter - nestedExitBefore) < 1,
    `closing parent during nested exit must not drop height (${nestedExitBefore} -> ${nestedExitAfter})`);
  await sb.pumpLayout();
  await env.advanceTimers(220);

  // R2 Finding 5: removing a child, letting its 120 ms fade finish (opacity 0, fx.collapse=true), then closing Parent
  // must preserve its remaining height WITHOUT flashing the deleted row back to full opacity!
  env.store.set("echo.system", { reduceMotion: true });
  sb.view.toggleFolder("Parent", sb.cx);
  await flushMicrotasks(12);
  sb.render();
  env.store.set("echo.system", { reduceMotion: false });
  sb.render();

  parentChildren = parentChildren.filter(([, name]) => name !== "faded.js");
  sb.view.refresh(sb.cx, true);
  await flushMicrotasks(12);
  sb.render();
  await sb.pumpLayout(); // RefreshRows driver starts 120ms fade
  await env.advanceTimers(125); // fade completes -> fx.collapse = true (opacity 0!)
  const preCloseCollapseFrame = sb.render();
  const preCloseCollapseList = find(preCloseCollapseFrame, "files-list");
  const fadingFx = sb.view.treeMotion.effects.get("Parent/faded.js");
  assert.equal(fadingFx?.collapse, true, "Parent/faded.js has finished 120ms fade and entered collapse");
  const preCloseCollapseH = sumSizes(preCloseCollapseList.vlistSizes);

  sb.view.toggleFolder("Parent", sb.cx);
  const closeWithFadedFrame = sb.render();
  const closeWithFadedList = find(closeWithFadedFrame, "files-list");
  const fadedCloseKeys = assertValidVlist(closeWithFadedList, "closing parent with already-faded collapsing child");
  const closeWithFadedH = sumSizes(closeWithFadedList.vlistSizes);
  assert.ok(Math.abs(closeWithFadedH - preCloseCollapseH) < 1,
    `closing parent during child collapse preserves remaining height (${preCloseCollapseH} -> ${closeWithFadedH})`);
  const fadedGhostIdx = fadedCloseKeys.findIndex(k => k.endsWith("-Parent/faded.js"));
  assert.ok(fadedGhostIdx >= 0, "collapsed faded child retains a height-preserving ghost slot");
  const fadedGhostNode = closeWithFadedList.vlistRender({ start: fadedGhostIdx, end: fadedGhostIdx + 1 })[0];
  assert.equal(find(fadedGhostNode, "files-departing-Parent/faded.js"), null,
    "already-faded child ghost must render as transparent spacer, not flash back to full opacity");
  assert.equal(find(fadedGhostNode, "files-row-Parent/faded.js"), null);
  assert.ok(closeWithFadedList.vlistSizes[fadedGhostIdx] > 20, "faded ghost keeps remaining collapse height");

  // R4 Finding 6 (Medium): triple reversal on a settled 50-child folder (close 100ms -> reopen 10ms -> close)
  // must preserve BOTH height AND rendered child opacity (no squaring 0.6930 -> 0.4802)!
  env.store.set("echo.system", { reduceMotion: true });
  sb.view.toggleFolder("Parent", sb.cx);
  await flushMicrotasks(12);
  sb.render();
  sb.view.toggleFolder("Parent/Child50", sb.cx);
  await flushMicrotasks(12);
  sb.render();
  env.store.set("echo.system", { reduceMotion: false });
  sb.render();
  sb.view.toggleFolder("Parent/Child50", sb.cx); // Click 1: close Child50
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(100);
  sb.view.toggleFolder("Parent/Child50", sb.cx); // Click 2: reopen Child50
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(10);
  const preTripleList = find(sb.render(), "files-list");
  const preTripleH = sumSizes(preTripleList.vlistSizes);
  const preTripleKeys = assertValidVlist(preTripleList, "R4 F6: before third click");
  const firstChild50Idx = preTripleKeys.indexOf("files-row-Parent/Child50/e-00.js");
  assert.ok(firstChild50Idx >= 0);
  const preTripleNode = preTripleList.vlistRender({ start: firstChild50Idx, end: firstChild50Idx + 1 })[0];
  const preTripleOpacity = preTripleNode.styles.opacity?.[0] ?? 1;
  assert.ok(preTripleOpacity > 0.2 && preTripleOpacity < 0.95, `intermediate reopen opacity (${preTripleOpacity})`);

  sb.view.toggleFolder("Parent/Child50", sb.cx); // Click 3: close Child50 again!
  const postTripleList = find(sb.render(), "files-list");
  const postTripleH = sumSizes(postTripleList.vlistSizes);
  const postTripleKeys = assertValidVlist(postTripleList, "R4 F6: after third click");
  assert.ok(Math.abs(postTripleH - preTripleH) < 1, `triple reversal preserves height (${preTripleH} -> ${postTripleH})`);
  const postChild50Idx = postTripleKeys.findIndex(k => k.endsWith("-Parent/Child50/e-00.js"));
  assert.equal(postChild50Idx, firstChild50Idx, "first child stays at exact same index/y on triple reversal");
  const postTripleNode = postTripleList.vlistRender({ start: postChild50Idx, end: postChild50Idx + 1 })[0];
  const postTripleOpacity = postTripleNode.styles.opacity?.[0] ?? 1;
  assert.ok(Math.abs(postTripleOpacity - preTripleOpacity) < 0.005,
    `triple reversal must apply folder opacity once, not square it (${preTripleOpacity} -> ${postTripleOpacity})`);
  await sb.pumpLayout();
  await env.advanceTimers(250);

  // R4 Finding 3 + R4 Mutation 1 + R4 Mutation 2:
  // Reopening parent during child exit with BOTH leading (before.js) and 499 trailing (s000..s498) live siblings
  // must preserve row paths & y coordinates under pointer (y=90 and y=5000), anchor first ghost immediately after p/q,
  // AND fade surplus ghost opacity smoothly across intermediate times!
  const trailListings = {
    "/repo": [["d", "p"], ["f", "after.txt"]],
    "/repo/p": [
      ["f", "before.js"],
      ["d", "q"],
      ...Array.from({ length: 499 }, (_, i) => ["f", `s-${String(i).padStart(3, "0")}.js`]),
    ],
    "/repo/p/q": Array.from({ length: 500 }, (_, i) => ["f", `x-${String(i).padStart(3, "0")}.js`]),
  };
  const trailEnv = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), trailListings[args.at(-1)] ?? []);
      return ok("");
    },
  });
  const sbTrail = await trailEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  trailEnv.store.set("echo.system", { reduceMotion: true });
  sbTrail.view.toggleFolder("p", sbTrail.cx);
  await flushMicrotasks(12);
  sbTrail.render();
  sbTrail.view.toggleFolder("p/q", sbTrail.cx);
  await flushMicrotasks(12);
  sbTrail.render();
  trailEnv.store.set("echo.system", { reduceMotion: false });
  sbTrail.render();

  const rowPathAtY = (list, targetY) => {
    let acc = 0;
    for (let i = 0; i < list.vlistCount; i++) {
      acc += list.vlistSizes[i];
      if (targetY < acc) {
        const k = list.vlistKeyFn(i);
        return { index: i, key: k, path: k.replace(/^files-(?:row|departing|ghost-\d+)-/, ""), yStart: acc - list.vlistSizes[i] };
      }
    }
    return null;
  };
  sbTrail.view.toggleFolder("p/q", sbTrail.cx); // start closing p/q
  sbTrail.render();
  await sbTrail.pumpLayout();
  await trailEnv.advanceTimers(40);
  sbTrail.view.toggleFolder("p", sbTrail.cx); // close p 40ms into p/q exit
  sbTrail.render();
  await sbTrail.pumpLayout();
  await trailEnv.advanceTimers(120); // p's extent now ~10,309pt < p's 14,000pt live target!
  const preReopenTrailList = find(sbTrail.render(), "files-list");
  const preReopenTrailH = sumSizes(preReopenTrailList.vlistSizes);
  const preAt90 = rowPathAtY(preReopenTrailList, 90);
  const preAt5000 = rowPathAtY(preReopenTrailList, 5000);
  assert.ok(preAt90.path.startsWith("p/q/x-"), `pre-reopen y=90 is a p/q grandchild (${preAt90.path})`);
  assert.ok(preAt5000.path.startsWith("p/q/x-"), `pre-reopen y=5000 is a p/q grandchild (${preAt5000.path})`);

  sbTrail.view.toggleFolder("p", sbTrail.cx); // reopen p!
  await flushMicrotasks(8);
  const postReopenTrailList = find(sbTrail.render(), "files-list");
  const postReopenTrailKeys = assertValidVlist(postReopenTrailList, "R4 F3: reopen with leading+trailing siblings");
  const postReopenTrailH = sumSizes(postReopenTrailList.vlistSizes);
  assert.ok(Math.abs(postReopenTrailH - preReopenTrailH) < 1,
    `total height preserved (${preReopenTrailH} -> ${postReopenTrailH})`);
  const postAt90 = rowPathAtY(postReopenTrailList, 90);
  const postAt5000 = rowPathAtY(postReopenTrailList, 5000);
  assert.equal(postAt90.path, preAt90.path, `y=90 must keep same row path across reopen (${preAt90.path} vs ${postAt90.path})`);
  assert.equal(postAt90.yStart, preAt90.yStart, "y=90 keeps exact coordinate");
  assert.equal(postAt5000.path, preAt5000.path, `y=5000 must keep same row path across reopen (${preAt5000.path} vs ${postAt5000.path})`);
  assert.equal(postAt5000.yStart, preAt5000.yStart, "y=5000 keeps exact coordinate");
  // R4 Mutation 1: first ghost p/q/x-000.js sits immediately after live p/q (NOT before p/before.js or after p/s-*!)
  const qLiveIdx = postReopenTrailKeys.indexOf("files-row-p/q");
  const firstGhostIdx = postReopenTrailKeys.findIndex(k => k.endsWith("-p/q/x-000.js"));
  assert.equal(firstGhostIdx, qLiveIdx + 1, "first surplus ghost is anchored immediately after preceding live key p/q (R4 Mut 1)");
  let firstGhostY = 0;
  for (let i = 0; i < firstGhostIdx; i++) firstGhostY += postReopenTrailList.vlistSizes[i];
  assert.equal(firstGhostY, preReopenTrailList.vlistSizes[0] + 2 * 26, "first ghost y sits right below p and p/q");

  // R4 Mutation 2: sample the same surplus ghost at two intermediate times -> composed opacity strictly decreases!
  const ghostOp0 = postReopenTrailList.vlistRender({ start: firstGhostIdx, end: firstGhostIdx + 1 })[0].styles.opacity?.[0] ?? 1;
  await sbTrail.pumpLayout();
  await trailEnv.advanceTimers(80);
  const midFadeTrailList = find(sbTrail.render(), "files-list");
  const midFadeKeys = assertValidVlist(midFadeTrailList, "R4 Mut 2: mid-fade surplus ghost");
  const midGhostIdx = midFadeKeys.findIndex(k => k.endsWith("-p/q/x-000.js"));
  assert.ok(midGhostIdx >= 0, "first ghost still fading at 80ms");
  const ghostOp80 = midFadeTrailList.vlistRender({ start: midGhostIdx, end: midGhostIdx + 1 })[0].styles.opacity?.[0] ?? 1;
  assert.ok(ghostOp80 < ghostOp0 - 0.05 && ghostOp80 > 0.01,
    `surplus ghost opacity must fade smoothly over reopen (${ghostOp0} -> ${ghostOp80})`);

  await trailEnv.advanceTimers(200);
  const finalTrailKeys = assertValidVlist(find(sbTrail.render(), "files-list"), "settled trailing siblings");
  assert.ok(finalTrailKeys.includes("files-row-p/s-498.js") && !finalTrailKeys.some(k => k.includes("p/q/x-")));
  await sbTrail.close();

  // R4 Finding 1 (High): closing parent p during bulk ordinary deletion collapse (500 -> 1 child) must NOT double-count
  // the 498 unemitted departing keys or leave independent descendant effects after root sibling after.txt!
  let foldBulkChildren = [
    ...Array.from({ length: 499 }, (_, i) => ["f", `d-${String(i).padStart(3, "0")}.js`]),
    ["f", "survive.js"],
  ];
  const foldBulkEnv = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") {
        const target = args.at(-1);
        if (target === "/repo") return makeListing("/repo", [["d", "p"], ["f", "after.txt"]]);
        if (target === "/repo/p") return makeListing("/repo/p", foldBulkChildren);
      }
      return ok("");
    },
  });
  const sbFoldBulk = await foldBulkEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  foldBulkEnv.store.set("echo.system", { reduceMotion: true });
  sbFoldBulk.view.toggleFolder("p", sbFoldBulk.cx);
  await flushMicrotasks(12);
  sbFoldBulk.render();
  foldBulkEnv.store.set("echo.system", { reduceMotion: false });
  sbFoldBulk.render();

  foldBulkChildren = [["f", "survive.js"]];
  sbFoldBulk.view.refresh(sbFoldBulk.cx, true);
  await flushMicrotasks(12);
  sbFoldBulk.render();
  await sbFoldBulk.pumpLayout();
  await foldBulkEnv.advanceTimers(120); // enter collapse
  sbFoldBulk.render();
  await sbFoldBulk.pumpLayout();
  await foldBulkEnv.advanceTimers(30); // mid-collapse (~12,600pt)
  const beforeFoldBulkH = sumSizes(find(sbFoldBulk.render(), "files-list").vlistSizes);
  sbFoldBulk.view.toggleFolder("p", sbFoldBulk.cx); // close p during bulk collapse!
  const afterFoldBulkList = find(sbFoldBulk.render(), "files-list");
  const afterFoldBulkKeys = assertValidVlist(afterFoldBulkList, "R4 F1: close p during bulk collapse");
  const afterFoldBulkH = sumSizes(afterFoldBulkList.vlistSizes);
  assert.ok(Math.abs(afterFoldBulkH - beforeFoldBulkH) < 1,
    `closing p during bulk collapse must preserve height without double-counting (${beforeFoldBulkH} -> ${afterFoldBulkH})`);
  assert.equal([...sbFoldBulk.view.treeMotion.effects.keys()].filter(k => k.startsWith("p/")).length, 0,
    "closing p consumes ALL 499 descendant RefreshRows effects (zero leaked effects)");
  const afterIdxBulk = afterFoldBulkKeys.indexOf("files-row-after.txt");
  assert.equal(afterFoldBulkKeys[afterIdxBulk + 1], "files-spacer-bottom",
    "root sibling after.txt sits immediately adjacent to bottom spacer with NO leaked collapse spacer after it");
  await sbFoldBulk.close();

  // R4 Finding 2 (High): immediate reopen of a rendered close seed during Show Hidden ON AND Show Hidden OFF
  // must keep captured visible extent on the first reopened frame (no snap to 14,063 or 445)!
  const shRevListings = {
    "/repo": [["d", "p"], ["f", "after.txt"]],
    "/repo/p": [
      ...Array.from({ length: 499 }, (_, i) => ["f", `.d-${String(i).padStart(3, "0")}`]),
      ["f", "ordinary.js"],
    ],
  };
  const shRevEnv = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), shRevListings[args.at(-1)] ?? []);
      return ok("");
    },
  });
  const sbShRev = await shRevEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  shRevEnv.store.set("echo.system", { reduceMotion: true });
  sbShRev.view.toggleFolder("p", sbShRev.cx);
  await flushMicrotasks(12);
  sbShRev.render();
  shRevEnv.store.set("echo.system", { reduceMotion: false });
  sbShRev.render();

  // Direction A: toggle Show Hidden ON, advance 42 ms, close p, render close seed, immediately reopen p before prime!
  find(sbShRev.render(), "files-hidden").handlers.on_click({}, sbShRev.cx);
  sbShRev.render();
  await sbShRev.pumpLayout();
  await shRevEnv.advanceTimers(42);
  const shOnBeforeCloseH = sumSizes(find(sbShRev.render(), "files-list").vlistSizes);
  assert.ok(shOnBeforeCloseH > 1000 && shOnBeforeCloseH < 13000, `mid Show Hidden ON height (${shOnBeforeCloseH})`);
  sbShRev.view.toggleFolder("p", sbShRev.cx);
  const shOnCloseSeedH = sumSizes(find(sbShRev.render(), "files-list").vlistSizes);
  assert.ok(Math.abs(shOnCloseSeedH - shOnBeforeCloseH) < 1, `close seed matches (${shOnBeforeCloseH} -> ${shOnCloseSeedH})`);
  sbShRev.view.toggleFolder("p", sbShRev.cx); // reopen BEFORE close prime!
  const shOnReopenH = sumSizes(find(sbShRev.render(), "files-list").vlistSizes);
  assert.ok(Math.abs(shOnReopenH - shOnCloseSeedH) < 1,
    `reopening rendered close seed mid-Show Hidden ON must NOT jump to 14,063 (${shOnCloseSeedH} -> ${shOnReopenH})`);
  await sbShRev.pumpLayout();
  await shRevEnv.advanceTimers(250);

  // Direction B: settled with dotfiles shown -> toggle Show Hidden OFF, advance 30 ms, close p, render close seed, reopen!
  find(sbShRev.render(), "files-hidden").handlers.on_click({}, sbShRev.cx);
  sbShRev.render();
  await sbShRev.pumpLayout();
  await shRevEnv.advanceTimers(30);
  const shOffBeforeCloseH = sumSizes(find(sbShRev.render(), "files-list").vlistSizes);
  sbShRev.view.toggleFolder("p", sbShRev.cx);
  const shOffCloseSeedH = sumSizes(find(sbShRev.render(), "files-list").vlistSizes);
  assert.ok(Math.abs(shOffCloseSeedH - shOffBeforeCloseH) < 1,
    `close seed mid-Show Hidden OFF must NOT double-count unrevealed tail (${shOffBeforeCloseH} -> ${shOffCloseSeedH})`);
  sbShRev.view.toggleFolder("p", sbShRev.cx); // reopen BEFORE close prime!
  const shOffReopenH = sumSizes(find(sbShRev.render(), "files-list").vlistSizes);
  assert.ok(Math.abs(shOffReopenH - shOffCloseSeedH) < 1,
    `reopening rendered close seed mid-Show Hidden OFF must NOT snap down (${shOffCloseSeedH} -> ${shOffReopenH})`);
  await sbShRev.pumpLayout();
  await shRevEnv.advanceTimers(250);

  // R5 Mutation 3 + R5 Finding 4 (Show Hidden toggled AFTER settled close seed, then reopened before prime!):
  // Settled p with hidden OFF (1 ordinary file) -> close p -> render close seed -> toggle Show Hidden ON -> reopen before prime!
  const settledHiddenOffH = sumSizes(find(sbShRev.render(), "files-list").vlistSizes);
  sbShRev.view.toggleFolder("p", sbShRev.cx); // close settled p (clippedSnapshot=false, showHidden=false)
  const settledCloseSeedList = find(sbShRev.render(), "files-list");
  assert.equal(sumSizes(settledCloseSeedList.vlistSizes), settledHiddenOffH);
  find(sbShRev.render(), "files-hidden").handlers.on_click({}, sbShRev.cx); // toggle filter while p is closing!
  sbShRev.view.toggleFolder("p", sbShRev.cx); // reopen BEFORE close prime!
  const reopenAfterFilterList = find(sbShRev.render(), "files-list");
  const reopenAfterFilterKeys = assertValidVlist(reopenAfterFilterList, "R5 Mut 3 & F4: reopen after Show Hidden ON");
  assert.ok(Math.abs(sumSizes(reopenAfterFilterList.vlistSizes) - settledHiddenOffH) < 1,
    `reopen after Show Hidden toggled on close seed must preserve extent (${settledHiddenOffH} -> ${sumSizes(reopenAfterFilterList.vlistSizes)}) (R5 Mut 3)`);
  assert.equal(reopenAfterFilterKeys[2], "files-row-p/ordinary.js",
    "p/ordinary.js keeps its position on first reopened frame instead of being replaced by .d-* dotfiles (R5 F4)");
  await sbShRev.pumpLayout();
  await shRevEnv.advanceTimers(250);

  // R5 Mutation 2: commit a changed listing (listingVersion++) between a settled close seed and reopen before prime!
  let mut2PChildren = Array.from({ length: 20 }, (_, i) => ["f", `file-${String(i).padStart(2, "0")}.js`]);
  const mut2Env = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") {
        if (args.at(-1) === "/repo") return makeListing("/repo", [["d", "p"], ["f", "after.txt"]]);
        if (args.at(-1) === "/repo/p") return makeListing("/repo/p", mut2PChildren);
      }
      return ok("");
    },
  });
  const sbMut2 = await mut2Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  mut2Env.store.set("echo.system", { reduceMotion: true });
  sbMut2.view.toggleFolder("p", sbMut2.cx);
  await flushMicrotasks(12);
  sbMut2.render();
  mut2Env.store.set("echo.system", { reduceMotion: false });
  sbMut2.render();
  const settled20H = sumSizes(find(sbMut2.render(), "files-list").vlistSizes);
  sbMut2.view.toggleFolder("p", sbMut2.cx); // close settled p (listingVersion = V)
  const closeSeed20H = sumSizes(find(sbMut2.render(), "files-list").vlistSizes);
  assert.equal(closeSeed20H, settled20H);
  // Commit changed listing (20 -> 60 files, bumping listingVersion) while p is on its close seed!
  mut2PChildren = Array.from({ length: 60 }, (_, i) => ["f", `file-${String(i).padStart(2, "0")}.js`]);
  sbMut2.view.entries.set("p", mut2PChildren.map(([, name]) => ({ name, dir: false })));
  sbMut2.view.listingVersion++;
  sbMut2.view.toggleFolder("p", sbMut2.cx); // reopen BEFORE close prime!
  const reopenMut2List = find(sbMut2.render(), "files-list");
  assertValidVlist(reopenMut2List, "R5 Mut 2: reopen after listingVersion change");
  assert.ok(Math.abs(sumSizes(reopenMut2List.vlistSizes) - closeSeed20H) < 1,
    `reopen after listingVersion change must keep 20-file seed extent, not jump to 60 (${closeSeed20H} -> ${sumSizes(reopenMut2List.vlistSizes)}) (R5 Mut 2)`);
  assert.equal(reopenMut2List.vlistKeyFn(2), "files-row-p/file-00.js");
  await sbMut2.close();

  // R6 Finding 2 (High): committing a 500-child listing via ordinary refresh() WHILE folder p is already opening
  // at 90ms (1 visible child -> 500 children) must NOT jump 87.5 -> 12,313, keeps following sibling y unchanged,
  // stays O(viewport) in a 160pt viewport, and settles to all 500 children!
  let r6f2Children = [["f", "only.js"]];
  const r6f2Env = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") {
        if (args.at(-1) === "/repo") return makeListing("/repo", [["d", "p"], ["f", "after.txt"]]);
        if (args.at(-1) === "/repo/p") return makeListing("/repo/p", r6f2Children);
      }
      return ok("");
    },
  });
  const sbR6F2 = await r6f2Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  let r6f2Builds = 0;
  const origR6F2Row = sbR6F2.view.row;
  sbR6F2.view.row = function (...args) { r6f2Builds++; return origR6F2Row.apply(this, args); };
  sbR6F2.render();
  sbR6F2.view.toggleFolder("p", sbR6F2.cx);
  await flushMicrotasks(12);
  sbR6F2.render();
  await sbR6F2.pumpLayout();
  await r6f2Env.advanceTimers(90);
  const r6f2BeforeList = find(sbR6F2.render(), "files-list");
  const r6f2BeforeKeys = assertValidVlist(r6f2BeforeList, "R6 F2 before refresh commit");
  const r6f2BeforeH = sumSizes(r6f2BeforeList.vlistSizes);
  const afterIdxBefore = r6f2BeforeKeys.indexOf("files-row-after.txt");
  let afterYBefore = 0;
  for (let i = 0; i < afterIdxBefore; i++) afterYBefore += r6f2BeforeList.vlistSizes[i];
  // Add 499 new children and call the ordinary refresh path!
  r6f2Children = [
    ["f", "only.js"],
    ...Array.from({ length: 499 }, (_, i) => ["f", `added-${String(i).padStart(3, "0")}.js`]),
  ];
  sbR6F2.view.refresh(sbR6F2.cx, true);
  await flushMicrotasks(12);
  const r6f2CommitList = find(sbR6F2.render(), "files-list");
  const r6f2CommitKeys = assertValidVlist(r6f2CommitList, "R6 F2 commit frame");
  const r6f2CommitH = sumSizes(r6f2CommitList.vlistSizes);
  const afterIdxCommit = r6f2CommitKeys.indexOf("files-row-after.txt");
  let afterYCommit = 0;
  for (let i = 0; i < afterIdxCommit; i++) afterYCommit += r6f2CommitList.vlistSizes[i];
  assert.ok(Math.abs(r6f2CommitH - r6f2BeforeH) < 1,
    `refresh during opening must NOT jump (${r6f2BeforeH} -> ${r6f2CommitH}) (R6 F2)`);
  assert.ok(Math.abs(afterYCommit - afterYBefore) < 0.5,
    `following sibling y stays fixed on refresh commit (${afterYBefore} -> ${afterYCommit}) (R6 F2)`);
  r6f2Builds = 0;
  r6f2CommitList.vlistRender(viewportRangeFor(r6f2CommitList.vlistSizes, 160, 0));
  assert.ok(r6f2Builds <= 10, `commit frame 160pt viewport builds <=10 rows, got ${r6f2Builds}`);
  await sbR6F2.pumpLayout();
  await r6f2Env.advanceTimers(40);
  const r6f2MidList = find(sbR6F2.render(), "files-list");
  r6f2Builds = 0;
  r6f2MidList.vlistRender(viewportRangeFor(r6f2MidList.vlistSizes, 160, 0));
  assert.ok(r6f2Builds <= 10, `mid-retarget 160pt viewport builds <=10 rows, got ${r6f2Builds}`);
  await r6f2Env.advanceTimers(220);
  const r6f2FinalKeys = assertValidVlist(find(sbR6F2.render(), "files-list"), "R6 F2 settled");
  assert.equal(r6f2FinalKeys.filter(k => k.startsWith("files-row-p/")).length, 500, "all 500 children settled");
  await sbR6F2.close();

  // R6 Finding 5 (Medium): retained path changing kind (file n200 -> directory n200 sorting first) during a
  // reopened disclosure must emit outgoing inert ghost + live incoming dir with distinct keys and NO 200-row jump at settlement!
  let r6f5DirMode = false;
  const r6f5Env = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") {
        if (args.at(-1) === "/repo") return makeListing("/repo", [["d", "p"], ["f", "after.txt"]]);
        if (args.at(-1) === "/repo/p") {
          return makeListing("/repo/p", Array.from({ length: 300 }, (_, i) => [
            r6f5DirMode && i === 200 ? "d" : "f",
            `n${String(i).padStart(3, "0")}`,
          ]));
        }
        if (args.at(-1) === "/repo/p/n200") return makeListing("/repo/p/n200", [["f", "inside.js"]]);
      }
      return ok("");
    },
  });
  const sbR6F5 = await r6f5Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  r6f5Env.store.set("echo.system", { reduceMotion: true });
  sbR6F5.view.toggleFolder("p", sbR6F5.cx);
  await flushMicrotasks(12);
  sbR6F5.render();
  r6f5Env.store.set("echo.system", { reduceMotion: false });
  sbR6F5.render();
  sbR6F5.view.toggleFolder("p", sbR6F5.cx); // close p
  sbR6F5.render();
  await sbR6F5.pumpLayout();
  await r6f5Env.advanceTimers(20);
  sbR6F5.view.toggleFolder("p", sbR6F5.cx); // reopen p
  sbR6F5.render();
  await sbR6F5.pumpLayout();
  const r6f5BeforeRefreshH = sumSizes(find(sbR6F5.render(), "files-list").vlistSizes);
  // Flip file n200 -> directory n200 and refresh!
  r6f5DirMode = true;
  sbR6F5.view.refresh(sbR6F5.cx, true);
  await flushMicrotasks(12);
  const r6f5CommitList = find(sbR6F5.render(), "files-list");
  const r6f5CommitKeys = assertValidVlist(r6f5CommitList, "R6 F5 first frame after kind change");
  assert.ok(Math.abs(sumSizes(r6f5CommitList.vlistSizes) - r6f5BeforeRefreshH) < 1,
    "kind-change refresh preserves total height on commit frame");
  const oldFileGhostKey = r6f5CommitKeys.find(k => k.startsWith("files-ghost-") && k.endsWith("-p/n200"));
  assert.ok(oldFileGhostKey, "outgoing old file n200 renders as inert ghost slot");
  const ranBeforeGhostClick = r6f5Env.ran.length;
  r6f5CommitList.handlers.on_item_click(oldFileGhostKey, sbR6F5.cx);
  assert.equal(r6f5Env.ran.length, ranBeforeGhostClick, "outgoing file n200 ghost click is inert");
  await sbR6F5.pumpLayout();
  // Advance to 179ms (1ms before 180ms settlement): dir n200 must ALREADY be at index 2, y=33!
  await r6f5Env.advanceTimers(179);
  const r6f5PreSettleList = find(sbR6F5.render(), "files-list");
  const r6f5PreSettleKeys = assertValidVlist(r6f5PreSettleList, "R6 F5 179ms before settlement");
  const preSettleDirIdx = r6f5PreSettleKeys.indexOf("files-row-p/n200");
  assert.equal(preSettleDirIdx, 2, `dir p/n200 must already be at index 2 before settlement, got ${preSettleDirIdx} (R6 F5)`);
  let preSettleDirY = 0;
  for (let i = 0; i < preSettleDirIdx; i++) preSettleDirY += r6f5PreSettleList.vlistSizes[i];
  assert.equal(Math.round(preSettleDirY), 31, `dir p/n200 sits at y=31 at 179ms, got ${preSettleDirY} (R6 F5)`);
  // Advance 2ms past settlement (181ms): exact same index 2, y=31, and clicking toggles the directory!
  await r6f5Env.advanceTimers(2);
  const r6f5PostSettleList = find(sbR6F5.render(), "files-list");
  const r6f5PostSettleKeys = assertValidVlist(r6f5PostSettleList, "R6 F5 181ms after settlement");
  const postSettleDirIdx = r6f5PostSettleKeys.indexOf("files-row-p/n200");
  assert.equal(postSettleDirIdx, 2, "dir p/n200 stays at index 2 after settlement (zero 200-row jump)");
  let postSettleDirY = 0;
  for (let i = 0; i < postSettleDirIdx; i++) postSettleDirY += r6f5PostSettleList.vlistSizes[i];
  assert.equal(Math.round(postSettleDirY), 31);
  r6f5PostSettleList.handlers.on_item_click("files-row-p/n200", sbR6F5.cx);
  await flushMicrotasks(12);
  assert.equal(sbR6F5.view.folders.has("p/n200"), true, "clicking live p/n200 toggles it as a directory");
  await sbR6F5.close();

  // R7 Finding 2 (High): shrinking a 500-child listing to 1 child during its entrance must NOT reveal
  // never-painted deleted rows (no jump 5,123 -> 6,532 -> 13,715!) or grow a partially clipped deleted tail!
  {
    let shrinkChildren = Array.from({ length: 500 }, (_, i) => ["f", `x${String(i).padStart(3, "0")}.js`]);
    const shrinkEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") {
          if (args.at(-1) === "/repo") return makeListing("/repo", [["d", "p"], ["f", "after.txt"]]);
          if (args.at(-1) === "/repo/p") return makeListing("/repo/p", shrinkChildren);
        }
        return ok("");
      },
    });
    const sbShrink = await shrinkEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    sbShrink.render();
    sbShrink.view.toggleFolder("p", sbShrink.cx);
    await flushMicrotasks(12);
    sbShrink.render();
    await sbShrink.pumpLayout();
    await shrinkEnv.advanceTimers(25);
    const shrinkBeforeList = find(sbShrink.render(), "files-list");
    const shrinkBeforeH = sumSizes(shrinkBeforeList.vlistSizes);
    const shrinkBeforeKeys = assertValidVlist(shrinkBeforeList, "R7 F2 pre-shrink");
    const paintedAtDelete = new Set(shrinkBeforeKeys.filter(k => k.includes("p/x")).map(k => k.slice(k.indexOf("p/"))));
    assert.ok(paintedAtDelete.size < 250, `only prefix painted at 25ms (${paintedAtDelete.size})`);
    // Shrink listing from 500 -> 1 file (x000.js) via normal refresh!
    shrinkChildren = [["f", "x000.js"]];
    sbShrink.view.refresh(sbShrink.cx, true);
    await flushMicrotasks(12);
    const shrinkCommitList = find(sbShrink.render(), "files-list");
    const shrinkCommitKeys = assertValidVlist(shrinkCommitList, "R7 F2 commit frame");
    const shrinkCommitH = sumSizes(shrinkCommitList.vlistSizes);
    assert.ok(Math.abs(shrinkCommitH - shrinkBeforeH) < 1,
      `shrinking target commit holds height (${shrinkBeforeH} -> ${shrinkCommitH}) (R7 F2)`);
    await sbShrink.pumpLayout();
    for (const dt of [10, 109]) {
      await shrinkEnv.advanceTimers(dt);
      const midList = find(sbShrink.render(), "files-list");
      const midKeys = assertValidVlist(midList, `R7 F2 +${dt}ms`);
      const midH = sumSizes(midList.vlistSizes);
      assert.ok(midH <= shrinkCommitH + 0.5,
        `shrinking target must NOT grow during exit (+${dt}ms: ${shrinkCommitH} -> ${midH}) (R7 F2)`);
      const leakedUnpainted = midKeys.filter(k => k.includes("p/x") && !paintedAtDelete.has(k.slice(k.indexOf("p/"))));
      assert.equal(leakedUnpainted.length, 0,
        `zero never-painted deleted keys may appear (+${dt}ms found ${leakedUnpainted.length}) (R7 F2)`);
    }
    await shrinkEnv.advanceTimers(300);
    const shrinkFinalList = find(shrinkEnv.render ? shrinkEnv.render() : sbShrink.render(), "files-list");
    assertValidVlist(shrinkFinalList, "R7 F2 settled");
    assert.equal(sumSizes(shrinkFinalList.vlistSizes), 85, "shrinking target settles cleanly at 85pt (top + p + x000 + after + bottom)");
    await sbShrink.close();

    // R8 Finding 1 (High): nested directory q inside opening p (with 15 regular files a0..a14) replaced by
    // regular file q (sorts AFTER a0..a14) must keep the collapsing group's ~8,708pt spacer across 119->120ms,
    // render it as a transparent non-interactive spacer, and hold exact extent across unrelated Show Hidden and parent fold at 128ms!
    const r8f1Kids = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
    let r8f1PEntries = [["d", "q"], ...Array.from({ length: 15 }, (_, i) => ["f", `a${i}`])];
    const r8f1Env = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") {
          const target = args.at(-1);
          if (target === "/repo") return makeListing("/repo", [["d", "p"], ["f", "z.txt"]]);
          if (target === "/repo/p") return makeListing("/repo/p", r8f1PEntries);
          if (target === "/repo/p/q") return makeListing("/repo/p/q", r8f1Kids);
        }
        return ok("");
      },
    });
    const sbR8F1 = await r8f1Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    sbR8F1.render();
    sbR8F1.view.toggleFolder("p", sbR8F1.cx);
    await flushMicrotasks(12);
    sbR8F1.render();
    await sbR8F1.pumpLayout();
    await r8f1Env.advanceTimers(40);
    sbR8F1.render();
    sbR8F1.view.toggleFolder("p/q", sbR8F1.cx);
    await flushMicrotasks(12);
    sbR8F1.render();
    await sbR8F1.pumpLayout();
    await r8f1Env.advanceTimers(50);
    const r8f1PreList = find(sbR8F1.render(), "files-list");
    const r8f1PreH = sumSizes(r8f1PreList.vlistSizes);
    // Replace p/q dir with regular file p/q (now sorts AFTER a0..a14)!
    r8f1PEntries = [["f", "q"], ...Array.from({ length: 15 }, (_, i) => ["f", `a${i}`])];
    sbR8F1.view.refresh(sbR8F1.cx, true);
    await flushMicrotasks(12);
    const r8f1CommitList = find(sbR8F1.render(), "files-list");
    assertValidVlist(r8f1CommitList, "R8 F1 commit");
    assert.ok(Math.abs(sumSizes(r8f1CommitList.vlistSizes) - r8f1PreH) < 0.5,
      `R8 F1 refresh commit holds extent (${r8f1PreH} -> ${sumSizes(r8f1CommitList.vlistSizes)})`);
    await sbR8F1.pumpLayout();
    await r8f1Env.advanceTimers(119);
    const r8f1List119 = find(sbR8F1.render(), "files-list");
    assertValidVlist(r8f1List119, "R8 F1 +119ms");
    const r8f1H119 = sumSizes(r8f1List119.vlistSizes);
    await r8f1Env.advanceTimers(1);
    const r8f1List120 = find(sbR8F1.render(), "files-list");
    const r8f1Keys120 = assertValidVlist(r8f1List120, "R8 F1 +120ms");
    const r8f1H120 = sumSizes(r8f1List120.vlistSizes);
    assert.ok(Math.abs(r8f1H120 - r8f1H119) < 5,
      `moved collapse spacer must NOT vanish at 120ms (${r8f1H119} -> ${r8f1H120}) (R8 F1)`);
    const collapseIdx = r8f1Keys120.findIndex(k => k.startsWith("files-collapse-"));
    const a0Idx120 = r8f1Keys120.indexOf("files-row-p/a0");
    assert.ok(collapseIdx >= 0 && r8f1List120.vlistSizes[collapseIdx] > 4000,
      `collapse spacer must remain present with full aggregate height at 120ms (idx=${collapseIdx}, h=${r8f1List120.vlistSizes[collapseIdx]}) (R8 F1)`);
    assert.ok(a0Idx120 > collapseIdx,
      `departing p/q collapse spacer stays ahead of sibling p/a0, not reordered behind file p/q (collapse=${collapseIdx}, a0=${a0Idx120}) (R8 F1)`);
    const spacerNode = r8f1List120.vlistRender({ start: collapseIdx, end: collapseIdx + 1 })[0];
    assert.equal(spacerNode.childrenList.length, 0, "collapse spacer renders as transparent empty spacer (R8 F1)");
    assertZeroEventHandlers([spacerNode], "R8 F1 collapse spacer");
    const openCallsOnSpacer = [];
    const origOpenSpacer = sbR8F1.view.openFile;
    sbR8F1.view.openFile = (f) => openCallsOnSpacer.push(f);
    r8f1List120.handlers.on_item_click(r8f1Keys120[collapseIdx], sbR8F1.cx);
    sbR8F1.view.openFile = origOpenSpacer;
    assert.equal(openCallsOnSpacer.length, 0, "clicking collapse spacer is inert (R8 F1)");
    // At +128ms: unrelated Show Hidden toggle AND parent fold must both hold exact extent!
    await r8f1Env.advanceTimers(8);
    const r8f1Frame128Pre = sbR8F1.render();
    const r8f1H128Pre = sumSizes(find(r8f1Frame128Pre, "files-list").vlistSizes);
    find(r8f1Frame128Pre, "files-hidden").handlers.on_click({}, sbR8F1.cx);
    const r8f1List128Hidden = find(sbR8F1.render(), "files-list");
    assertValidVlist(r8f1List128Hidden, "R8 F1 +128ms Show Hidden");
    const r8f1H128Hidden = sumSizes(r8f1List128Hidden.vlistSizes);
    assert.ok(Math.abs(r8f1H128Hidden - r8f1H128Pre) < 0.5,
      `unrelated Show Hidden at 128ms must hold extent (${r8f1H128Pre} -> ${r8f1H128Hidden}) (R8 F1)`);
    sbR8F1.view.toggleFolder("p", sbR8F1.cx);
    const r8f1List128Fold = find(sbR8F1.render(), "files-list");
    assertValidVlist(r8f1List128Fold, "R8 F1 +128ms fold p");
    const r8f1H128Fold = sumSizes(r8f1List128Fold.vlistSizes);
    assert.ok(Math.abs(r8f1H128Fold - r8f1H128Hidden) < 0.5,
      `parent fold at 128ms must hold extent (${r8f1H128Hidden} -> ${r8f1H128Fold}) (R8 F1)`);
    await r8f1Env.advanceTimers(400);
    assertValidVlist(find(sbR8F1.render(), "files-list"), "R8 F1 settled");
    await sbR8F1.close();
  }

  // R7 Finding 1 (High) + R7 Mutation 3 + R7 Finding 5 (Medium):
  // (a) Deleting an opening ordinary directory p on disk preserves Frame-0 continuity, shrinks inert ghosts (kills R7 Mut 3),
  //     AND enabling Show Hidden during that exit must NOT cancel/drop it (5,084 -> 35)!
  // (b) Deleting a dotdirectory .d on disk while filtered out + Show Hidden ON preserves its exit & deadline!
  // (c) Replacing actively opening directory p with regular file p preserves exact total height (no +28pt double parent!),
  //     keeps old dir ghost inert, and binds new file row to open regular file p!
  {
    let rootEntriesR7 = [["d", "p"], ["f", "after.txt"]];
    const pKidsR7 = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
    const r7f1Env = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") {
          if (args.at(-1) === "/repo") return makeListing("/repo", rootEntriesR7);
          if (args.at(-1) === "/repo/p") return makeListing("/repo/p", pKidsR7);
        }
        return ok("");
      },
    });
    const sbR7F1 = await r7f1Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    sbR7F1.render();
    sbR7F1.view.toggleFolder("p", sbR7F1.cx);
    await flushMicrotasks(12);
    sbR7F1.render();
    await sbR7F1.pumpLayout();
    await r7f1Env.advanceTimers(25);
    const preDelH = sumSizes(find(sbR7F1.render(), "files-list").vlistSizes);
    // Remove p on disk via normal refresh (R7 Mut 3)!
    rootEntriesR7 = [["f", "after.txt"]];
    sbR7F1.view.refresh(sbR7F1.cx, true);
    await flushMicrotasks(12);
    const delCommitList = find(sbR7F1.render(), "files-list");
    const delCommitKeys = assertValidVlist(delCommitList, "R7 F1 & Mut 3 commit frame");
    assert.ok(Math.abs(sumSizes(delCommitList.vlistSizes) - preDelH) < 1,
      `removed opening dir keeps Frame-0 continuity (${preDelH} -> ${sumSizes(delCommitList.vlistSizes)}) (R7 Mut 3)`);
    const delGhostKey = delCommitKeys.find(k => k.startsWith("files-ghost-") && k.endsWith("-p"));
    assert.ok(delGhostKey, "removed dir renders inert ghost slot");
    const ranBeforeDelGhost = r7f1Env.ran.length;
    delCommitList.handlers.on_item_click(delGhostKey, sbR7F1.cx);
    assert.equal(r7f1Env.ran.length, ranBeforeDelGhost, "removed dir ghost click is inert (R7 Mut 3)");
    await sbR7F1.pumpLayout();
    await r7f1Env.advanceTimers(25);
    const midDelH = sumSizes(find(sbR7F1.render(), "files-list").vlistSizes);
    assert.ok(midDelH > 1000 && midDelH < preDelH, `removed dir shrinks smoothly (${midDelH}) (R7 Mut 3)`);
    const findPhaseByPath = (map, target) => {
      for (const [k, v] of map ?? []) if ((v.folderPath ?? k) === target) return v;
      return undefined;
    };
    const delDeadlineBeforeToggle = findPhaseByPath(sbR7F1.view.disclosures, "p")?.at;
    assert.ok(Number.isFinite(delDeadlineBeforeToggle), "detached filesystem exit phase exists with valid start time");
    // Enable Show Hidden -> must NOT cancel unrelated filesystem deletion (R7 F1)!
    find(sbR7F1.render(), "files-hidden").handlers.on_click({}, sbR7F1.cx);
    const afterFilterDelList = find(sbR7F1.render(), "files-list");
    assertValidVlist(afterFilterDelList, "R7 F1 after Show Hidden ON");
    const afterFilterDelH = sumSizes(afterFilterDelList.vlistSizes);
    assert.ok(Math.abs(afterFilterDelH - midDelH) < 1,
      `Show Hidden must NOT cancel unrelated filesystem exit (${midDelH} -> ${afterFilterDelH}) (R7 F1)`);
    assert.equal(findPhaseByPath(sbR7F1.view.disclosures, "p")?.at, delDeadlineBeforeToggle, "exit deadline preserved across Show Hidden");
    await r7f1Env.advanceTimers(200);
    assert.equal(sbR7F1.view.disclosures.size, 0, "filesystem exit cleans up cleanly");
    await sbR7F1.close();

    // (b) Dotfolder deleted on disk while filtered out -> enabling Show Hidden preserves its exit & deadline!
    let dotRootR7 = [["d", ".d"], ["f", "after.txt"]];
    const dotDelEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") {
          if (args.at(-1) === "/repo") return makeListing("/repo", dotRootR7);
          if (args.at(-1) === "/repo/.d") return makeListing("/repo/.d", pKidsR7);
        }
        return ok("");
      },
    });
    const sbDotDel = await dotDelEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    dotDelEnv.store.set("echo.system", { reduceMotion: true });
    find(sbDotDel.render(), "files-hidden").handlers.on_click({}, sbDotDel.cx); // Show Hidden ON
    sbDotDel.render();
    dotDelEnv.store.set("echo.system", { reduceMotion: false });
    sbDotDel.render();
    sbDotDel.view.toggleFolder(".d", sbDotDel.cx);
    await flushMicrotasks(12);
    sbDotDel.render();
    await sbDotDel.pumpLayout();
    await dotDelEnv.advanceTimers(25);
    find(sbDotDel.render(), "files-hidden").handlers.on_click({}, sbDotDel.cx); // hide .d -> detached
    sbDotDel.render();
    await sbDotDel.pumpLayout();
    await dotDelEnv.advanceTimers(20);
    dotRootR7 = [["f", "after.txt"]]; // delete .d on disk while hidden!
    sbDotDel.view.refresh(sbDotDel.cx, true);
    await flushMicrotasks(12);
    const dotBeforeShowH = sumSizes(find(sbDotDel.render(), "files-list").vlistSizes);
    const dotAtBefore = sbDotDel.view.disclosures.get(".d")?.at;
    find(sbDotDel.render(), "files-hidden").handlers.on_click({}, sbDotDel.cx); // Show Hidden ON!
    const dotAfterShowH = sumSizes(find(sbDotDel.render(), "files-list").vlistSizes);
    assert.ok(Math.abs(dotAfterShowH - dotBeforeShowH) < 1,
      `deleted dotdir must NOT cancel exit on Show Hidden ON (${dotBeforeShowH} -> ${dotAfterShowH}) (R7 F1)`);
    assert.equal(sbDotDel.view.disclosures.get(".d")?.at, dotAtBefore, "deleted dotdir keeps exit deadline");
    await dotDelEnv.advanceTimers(200);
    assert.equal(sbDotDel.view.disclosures.size, 0);
    await sbDotDel.close();

    // (c) R7 Finding 5 (Medium): replacing actively opening directory p itself with regular file p!
    let repRootR7 = [["d", "p"], ["f", "after.txt"]];
    const repEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") {
          if (args.at(-1) === "/repo") return makeListing("/repo", repRootR7);
          if (args.at(-1) === "/repo/p") return makeListing("/repo/p", pKidsR7);
        }
        return ok("");
      },
    });
    const sbRep = await repEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    sbRep.render();
    sbRep.view.toggleFolder("p", sbRep.cx);
    await flushMicrotasks(12);
    sbRep.render();
    await sbRep.pumpLayout();
    await repEnv.advanceTimers(25);
    const repPreList = find(sbRep.render(), "files-list");
    const repPreKeys = assertValidVlist(repPreList, "R7 F5 pre-replace");
    const repPreH = sumSizes(repPreList.vlistSizes);
    const afterIdxRepPre = repPreKeys.indexOf("files-row-after.txt");
    let afterYRepPre = 0;
    for (let i = 0; i < afterIdxRepPre; i++) afterYRepPre += repPreList.vlistSizes[i];
    // Replace directory p with regular file p!
    repRootR7 = [["f", "p"], ["f", "after.txt"]];
    sbRep.view.refresh(sbRep.cx, true);
    await flushMicrotasks(12);
    const repCommitFrame = sbRep.render();
    // R8 Finding 4 (Low): replacing an opening directory enqueues exactly ONE disclosure prime (no duplicate prime ID)!
    const collectPrimeIds = (node, out = []) => {
      if (!node || typeof node !== "object") return out;
      if (typeof node.elementId === "string" && node.elementId.startsWith("files-disclosure-")) out.push(node.elementId);
      for (const c of node.childrenList ?? []) collectPrimeIds(c, out);
      return out;
    };
    const repCommitPrimes = collectPrimeIds(repCommitFrame);
    assert.equal(repCommitPrimes.length, 1,
      `replacing opening dir must enqueue exactly 1 layout prime, got ${JSON.stringify(repCommitPrimes)} (R8 F4)`);
    const repCommitList = find(repCommitFrame, "files-list");
    const repCommitKeys = assertValidVlist(repCommitList, "R7 F5 commit frame");
    const repCommitH = sumSizes(repCommitList.vlistSizes);
    assert.ok(Math.abs(repCommitH - repPreH) < 0.5,
      `replacing opening dir p with file p must NOT double-count parent (+28pt) (${repPreH} -> ${repCommitH}) (R7 F5)`);
    const afterIdxRepCommit = repCommitKeys.indexOf("files-row-after.txt");
    let afterYRepCommit = 0;
    for (let i = 0; i < afterIdxRepCommit; i++) afterYRepCommit += repCommitList.vlistSizes[i];
    assert.ok(Math.abs(afterYRepCommit - afterYRepPre) < 0.5,
      `following sibling after.txt keeps exact top on replacement (${afterYRepPre} -> ${afterYRepCommit}) (R7 F5)`);
    const oldDirGhost = repCommitKeys.find(k => k.startsWith("files-ghost-") && k.endsWith("-d-p"));
    assert.ok(oldDirGhost, "old dir p renders as inert ghost");
    const ranBeforeDirGhost = repEnv.ran.length;
    repCommitList.handlers.on_item_click(oldDirGhost, sbRep.cx);
    assert.equal(repEnv.ran.length, ranBeforeDirGhost, "old dir p ghost click is inert");
    await sbRep.pumpLayout();
    await repEnv.advanceTimers(70);
    const repMidList = find(sbRep.render(), "files-list");
    const repMidKeys = assertValidVlist(repMidList, "R7 F5 mid-replace");
    const pMidIdx = repMidKeys.indexOf("files-row-p");
    assert.ok(pMidIdx >= 0, "incoming regular file p grows in mid-transition");
    // R8 Mutation 2: replacement height at 70ms must be 26 * (70/140)^3 = 3.25pt (not snapped to 26pt)!
    assert.ok(Math.abs(repMidList.vlistSizes[pMidIdx] - 3.25) < 0.1,
      `replacement file height at 70ms must be ~3.25pt, got ${repMidList.vlistSizes[pMidIdx]} (R8 Mut 2)`);
    // R8 Mutation 3: replacement opacity at 70ms must be ~0.125 and increase smoothly at 110ms (not forced to 1)!
    const pMidOp70 = repMidList.vlistRender({ start: pMidIdx, end: pMidIdx + 1 })[0].styles.opacity?.[0] ?? 1;
    assert.ok(Math.abs(pMidOp70 - 0.125) < 0.02,
      `replacement file opacity at 70ms must be ~0.125, got ${pMidOp70} (R8 Mut 3)`);
    // R8 Mutation 4: clicking incoming replacement file while its phase is active must open /repo/p once!
    const midOpenCalls = [];
    const origOpenFileRep = sbRep.view.openFile;
    sbRep.view.openFile = (file) => midOpenCalls.push(file);
    repMidList.handlers.on_item_click("files-row-p", sbRep.cx);
    sbRep.view.openFile = origOpenFileRep;
    assert.equal(midOpenCalls.length, 1, "active-phase click on incoming replacement dispatches openFile once (R8 Mut 4)");
    assert.equal(midOpenCalls[0].path, "/repo/p", "active-phase click targets /repo/p (R8 Mut 4)");
    await repEnv.advanceTimers(40); // 110ms into 140ms transition -> q ≈ 0.485
    const repMidList110 = find(sbRep.render(), "files-list");
    const repMidKeys110 = assertValidVlist(repMidList110, "R8 Mut 3 +110ms");
    const pMidIdx110 = repMidKeys110.indexOf("files-row-p");
    const pMidOp110 = repMidList110.vlistRender({ start: pMidIdx110, end: pMidIdx110 + 1 })[0].styles.opacity?.[0] ?? 1;
    assert.ok(pMidOp110 > 0.4 && pMidOp110 < 0.9,
      `replacement file opacity increases smoothly before settlement (got ${pMidOp110} at 110ms) (R8 Mut 3)`);
    await repEnv.advanceTimers(80);
    const repFinalList = find(sbRep.render(), "files-list");
    const repFinalKeys = assertValidVlist(repFinalList, "R7 F5 settled");
    const pFinalIdx = repFinalKeys.indexOf("files-row-p");
    assert.equal(pFinalIdx, 2, "settled regular file p sorts alphabetically after after.txt");
    assert.equal(repFinalList.vlistSizes[pFinalIdx], 26);
    // Clicking settled files-row-p dispatches regular file click (NOT toggleFolder)!
    const settledOpenCalls = [];
    sbRep.view.openFile = (file) => settledOpenCalls.push(file);
    repFinalList.handlers.on_item_click("files-row-p", sbRep.cx);
    sbRep.view.openFile = origOpenFileRep;
    assert.equal(sbRep.view.folders.has("p"), false, "clicking replaced file p does not toggle it as a folder");
    assert.equal(settledOpenCalls.length, 1);
    assert.equal(settledOpenCalls[0].path, "/repo/p");
    await sbRep.close();

    // (d) R8 Finding 2 (Medium): recreating a deleted directory p/q during its exit keeps old and new incarnations
    // separate — closing p preserves both extents (no -28pt drop), and opening recreated p/q opens only new.txt
    // with old ghosts inert!
    for (const clickMode of ["close-p", "open-q"]) {
      const r8f2OldKids = Array.from({ length: 100 }, (_, i) => ["f", `old-${String(i).padStart(3, "0")}.js`]);
      let r8f2P = [["d", "q"], ["f", "sib.txt"]];
      let r8f2Q = r8f2OldKids;
      const r8f2Env = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            const target = args.at(-1);
            if (target === "/repo") return makeListing("/repo", [["d", "p"], ["f", "z.txt"]]);
            if (target === "/repo/p") return makeListing("/repo/p", r8f2P);
            if (target === "/repo/p/q") return makeListing("/repo/p/q", r8f2Q);
          }
          return ok("");
        },
      });
      const sbR8F2 = await r8f2Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbR8F2.render();
      sbR8F2.view.toggleFolder("p", sbR8F2.cx);
      await flushMicrotasks(12);
      sbR8F2.render();
      await sbR8F2.pumpLayout();
      await r8f2Env.advanceTimers(300);
      sbR8F2.render();
      sbR8F2.view.toggleFolder("p/q", sbR8F2.cx);
      await flushMicrotasks(12);
      sbR8F2.render();
      await sbR8F2.pumpLayout();
      await r8f2Env.advanceTimers(40);
      sbR8F2.render();
      // Remove p/q on disk -> starts detached exit
      r8f2P = [["f", "sib.txt"]];
      r8f2Q = [];
      sbR8F2.view.refresh(sbR8F2.cx, true);
      await flushMicrotasks(12);
      assertValidVlist(find(sbR8F2.render(), "files-list"), `R8 F2(${clickMode}) after delete`);
      await sbR8F2.pumpLayout();
      await r8f2Env.advanceTimers(35);
      sbR8F2.render();
      // Recreate p/q containing only new.txt while old p/q is still exiting!
      r8f2P = [["d", "q"], ["f", "sib.txt"]];
      r8f2Q = [["f", "new.txt"]];
      sbR8F2.view.refresh(sbR8F2.cx, true);
      await flushMicrotasks(12);
      assertValidVlist(find(sbR8F2.render(), "files-list"), `R8 F2(${clickMode}) after recreate`);
      await sbR8F2.pumpLayout();
      await r8f2Env.advanceTimers(35);
      const preListF2 = find(sbR8F2.render(), "files-list");
      const preKeysF2 = assertValidVlist(preListF2, `R8 F2(${clickMode}) pre-click`);
      const preHF2 = sumSizes(preListF2.vlistSizes);
      assert.ok(preKeysF2.some(k => k.startsWith("files-ghost-") && k.endsWith("-d-p/q")), "old p/q ghost present");
      assert.ok(preKeysF2.includes("files-row-p/q"), "new live p/q row present");
      if (clickMode === "close-p") {
        sbR8F2.view.toggleFolder("p", sbR8F2.cx);
        const postListF2 = find(sbR8F2.render(), "files-list");
        assertValidVlist(postListF2, "R8 F2 close-p post-click");
        const postHF2 = sumSizes(postListF2.vlistSizes);
        assert.ok(Math.abs(postHF2 - preHF2) < 0.5,
          `closing p while old & recreated p/q coexist must preserve both extents (${preHF2} -> ${postHF2}) (R8 F2)`);
        // Reopening p immediately while old detached p/q + recreated live p/q are both in p.ghosts must keep
        // live files-row-p/q matched to the recreated row AFTER old departing children (kills detachedGhost exclusion bypass)!
        await sbR8F2.pumpLayout();
        await r8f2Env.advanceTimers(15);
        sbR8F2.render();
        sbR8F2.view.toggleFolder("p", sbR8F2.cx);
        const reopenListF2 = find(sbR8F2.render(), "files-list");
        const reopenKeysF2 = assertValidVlist(reopenListF2, "R8 F2 close->reopen p");
        const reopenOldChildIdx = reopenKeysF2.findIndex(k => k.includes("old-000.js"));
        const reopenLiveQIdx = reopenKeysF2.indexOf("files-row-p/q");
        assert.ok(reopenOldChildIdx >= 0 && reopenLiveQIdx > reopenOldChildIdx,
          `reopening p keeps live p/q after old departing p/q subtree (old0=${reopenOldChildIdx}, liveQ=${reopenLiveQIdx})`);
      } else {
        sbR8F2.view.toggleFolder("p/q", sbR8F2.cx);
        await flushMicrotasks(12);
        const postListF2 = find(sbR8F2.render(), "files-list");
        assertValidVlist(postListF2, "R8 F2 open-q post-click");
        const postHF2 = sumSizes(postListF2.vlistSizes);
        assert.ok(Math.abs(postHF2 - preHF2) < 0.5,
          `opening recreated p/q must hold extent (${preHF2} -> ${postHF2}) (R8 F2)`);
        await sbR8F2.pumpLayout();
        await r8f2Env.advanceTimers(50);
        const midListF2 = find(sbR8F2.render(), "files-list");
        const midKeysF2 = assertValidVlist(midListF2, "R8 F2 open-q +50ms");
        const liveQIdx = midKeysF2.indexOf("files-row-p/q");
        const newTxtIdx = midKeysF2.indexOf("files-row-p/q/new.txt");
        assert.ok(liveQIdx >= 0 && newTxtIdx === liveQIdx + 1,
          `recreated p/q must open directly to new.txt without inserting old p/q ghost inside it (got ${JSON.stringify(midKeysF2.slice(liveQIdx, liveQIdx + 4))}) (R8 F2)`);
        const f2Calls = [];
        const origOpenF2 = sbR8F2.view.openFile;
        sbR8F2.view.openFile = (f) => f2Calls.push(f);
        const oldGhostQ = midKeysF2.find(k => k.startsWith("files-ghost-") && k.endsWith("-d-p/q"));
        const oldGhostChild = midKeysF2.find(k => k.startsWith("files-ghost-") && k.includes("old-000.js"));
        if (oldGhostQ) midListF2.handlers.on_item_click(oldGhostQ, sbR8F2.cx);
        if (oldGhostChild) midListF2.handlers.on_item_click(oldGhostChild, sbR8F2.cx);
        assert.equal(f2Calls.length, 0, "departing old p/q and its old children are inert (R8 F2)");
        midListF2.handlers.on_item_click("files-row-p/q/new.txt", sbR8F2.cx);
        sbR8F2.view.openFile = origOpenF2;
        assert.equal(f2Calls.length, 1, "new.txt inside recreated p/q is actionable (R8 F2)");
        assert.equal(f2Calls[0].path, "/repo/p/q/new.txt");
      }
      await r8f2Env.advanceTimers(400);
      assertValidVlist(find(sbR8F2.render(), "files-list"), `R8 F2(${clickMode}) settled`);
      await sbR8F2.close();
    }

    // (d2) R9 Finding 2 (High): reopening a recreated SETTLED directory z while its preceding incarnation's
    // ordinary RefreshRows removals are fading (25ms) or collapsing (130ms) — with both different-name and
    // same-name children — must preserve total extent and following sibling position, isolate old removals into
    // an inert detached exit, and never let deleted rows re-enter the new opening!
    for (const timing of ["fade-25ms", "collapse-130ms"]) {
      for (const childMode of ["diff-name", "same-name"]) {
        const oldZKids = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
        let r9f2Root = [["d", "z"], ["f", "after.txt"]];
        let r9f2Z = oldZKids;
        const r9f2Env = createHostEnv({
          inspectorOpen: true,
          exec: (bin, args) => {
            if (bin === "sh" && args[2] === "files") {
              if (args.at(-1) === "/repo") return makeListing("/repo", r9f2Root);
              if (args.at(-1) === "/repo/z") return makeListing("/repo/z", r9f2Z);
            }
            return ok("");
          },
        });
        const sbR9F2 = await r9f2Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
        await flushMicrotasks(12);
        sbR9F2.render();
        sbR9F2.view.toggleFolder("z", sbR9F2.cx);
        await flushMicrotasks(12);
        sbR9F2.render();
        await sbR9F2.pumpLayout();
        await r9f2Env.advanceTimers(300); // fully settled!
        sbR9F2.render();
        assert.equal(sbR9F2.view.disclosures.size, 0, "R9 F2 original z settled");
        // Delete settled z on disk -> ordinary RefreshRows removals!
        r9f2Root = [["f", "after.txt"]];
        r9f2Z = [];
        sbR9F2.view.refresh(sbR9F2.cx, true);
        await flushMicrotasks(12);
        sbR9F2.render();
        await sbR9F2.pumpLayout();
        await r9f2Env.advanceTimers(timing === "fade-25ms" ? 25 : 130);
        sbR9F2.render();
        // Recreate z with 1 child (either fresh.txt or reused c000.js)
        const newChildName = childMode === "diff-name" ? "fresh.txt" : "c000.js";
        r9f2Root = [["d", "z"], ["f", "after.txt"]];
        r9f2Z = [["f", newChildName]];
        sbR9F2.view.refresh(sbR9F2.cx, true);
        await flushMicrotasks(12);
        sbR9F2.render();
        await sbR9F2.pumpLayout();
        await r9f2Env.advanceTimers(5);
        const r9f2PreList = find(sbR9F2.render(), "files-list");
        const r9f2PreKeys = assertValidVlist(r9f2PreList, `R9 F2(${timing},${childMode}) pre-click`);
        const r9f2PreH = sumSizes(r9f2PreList.vlistSizes);
        const r9f2AfterIdxPre = r9f2PreKeys.indexOf("files-row-after.txt");
        let r9f2AfterYPre = 0;
        for (let i = 0; i < r9f2AfterIdxPre; i++) r9f2AfterYPre += r9f2PreList.vlistSizes[i];
        // Click recreated z to open!
        sbR9F2.view.toggleFolder("z", sbR9F2.cx);
        await flushMicrotasks(12);
        const r9f2ClickList = find(sbR9F2.render(), "files-list");
        const r9f2ClickKeys = assertValidVlist(r9f2ClickList, `R9 F2(${timing},${childMode}) click`);
        const r9f2ClickH = sumSizes(r9f2ClickList.vlistSizes);
        const r9f2AfterIdxClick = r9f2ClickKeys.indexOf("files-row-after.txt");
        let r9f2AfterYClick = 0;
        for (let i = 0; i < r9f2AfterIdxClick; i++) r9f2AfterYClick += r9f2ClickList.vlistSizes[i];
        assert.ok(Math.abs(r9f2ClickH - r9f2PreH) < 0.5,
          `R9 F2(${timing},${childMode}) click must preserve extent (${r9f2PreH} -> ${r9f2ClickH})`);
        assert.ok(Math.abs(r9f2AfterYClick - r9f2AfterYPre) < 0.5,
          `R9 F2(${timing},${childMode}) following sibling after.txt must stay pinned (${r9f2AfterYPre} -> ${r9f2AfterYClick})`);
        // R10 Mut 3: live z MUST precede the transferred old child ghosts on the click frame (anchor !== null)!
        const r9f2ClickZIdx = r9f2ClickKeys.indexOf("files-row-z");
        const r9f2ClickFirstGhostIdx = r9f2ClickKeys.findIndex(k => k.startsWith("files-ghost-"));
        assert.ok(r9f2ClickZIdx >= 0 && r9f2ClickFirstGhostIdx > r9f2ClickZIdx,
          `R9 F2(${timing},${childMode}) live z must precede transferred old ghosts (z=${r9f2ClickZIdx}, ghost=${r9f2ClickFirstGhostIdx}) (R10 Mut 3)`);
        if (timing === "fade-25ms") {
          // R10 Mut 1: transferred fading children keep exact RefreshRows opacity at 30ms (~0.984375, not 1)!
          const op30 = r9f2ClickList.vlistRender({ start: r9f2ClickFirstGhostIdx, end: r9f2ClickFirstGhostIdx + 1 })[0].styles.opacity?.[0] ?? 1;
          assert.ok(Math.abs(op30 - 0.984375) < 0.005,
            `R10 F2 / Mut 1 transferred fading child opacity at 30ms must be ~0.984375, got ${op30}`);
        }
        await sbR9F2.pumpLayout();
        await r9f2Env.advanceTimers(10);
        const r9f2MidList = find(sbR9F2.render(), "files-list");
        const r9f2MidKeys = assertValidVlist(r9f2MidList, `R9 F2(${timing},${childMode}) +10ms`);
        assert.deepEqual(
          r9f2MidKeys.filter(k => k.startsWith("files-row-z/")),
          [`files-row-z/${newChildName}`],
          `R9 F2(${timing},${childMode}) only recreated child opens live`,
        );
        assert.equal(
          r9f2MidKeys.filter(k => k.startsWith("files-departing-z/")).length,
          0,
          `R9 F2(${timing},${childMode}) zero deleted RefreshRows keys re-enter`,
        );
        // Verify old ghost is STILL present at +10ms (kills R10 Mut 2: duration=1ms!) and inert while new child is actionable!
        const r9f2Calls = [];
        const origR9F2Open = sbR9F2.view.openFile;
        sbR9F2.view.openFile = (f) => r9f2Calls.push(f);
        const r9f2GhostKey = r9f2MidKeys.find(k => k.startsWith("files-ghost-"));
        assert.ok(r9f2GhostKey, `R10 Mut 2: old detached block must still exist at +10ms (${timing},${childMode})`);
        r9f2MidList.handlers.on_item_click(r9f2GhostKey, sbR9F2.cx);
        assert.equal(r9f2Calls.length, 0, "R9 F2 old ghost click is inert");
        r9f2MidList.handlers.on_item_click(`files-row-z/${newChildName}`, sbR9F2.cx);
        sbR9F2.view.openFile = origR9F2Open;
        assert.equal(r9f2Calls.length, 1);
        assert.equal(r9f2Calls[0].path, `/repo/z/${newChildName}`);

        // R10 Finding 2 (Medium): transferred ordinary removals preserve exact RefreshRows fade (120ms) and collapse (140ms) clocks!
        const oldBlockStats = (list, keys) => {
          let h = 0;
          let firstIdx = -1;
          for (let i = 0; i < keys.length; i++) {
            if (!keys[i].startsWith("files-ghost-")) continue;
            h += list.vlistSizes[i];
            if (firstIdx < 0) firstIdx = i;
          }
          let op = null;
          if (firstIdx >= 0) {
            const node = list.vlistRender({ start: firstIdx, end: firstIdx + 1 })[0];
            op = node.childrenList.length === 0 ? 0 : (node.styles.opacity?.[0] ?? 1);
          }
          return { h, op, exists: firstIdx >= 0 };
        };
        if (timing === "fade-25ms") {
          // Currently at elapsed = 40ms from original removal prime.
          await r9f2Env.advanceTimers(79); // t = 119ms
          const l119 = find(sbR9F2.render(), "files-list");
          const s119 = oldBlockStats(l119, assertValidVlist(l119, "R10 F2 fade t=119ms"));
          assert.ok(Math.abs(s119.h - 12974) < 0.05, `fade height holds 12974 at 119ms, got ${s119.h} (R10 F2)`);
          assert.ok(s119.op > 0.01 && s119.op < 0.05, `fade opacity at 119ms ~0.025, got ${s119.op} (R10 F2)`);
          await r9f2Env.advanceTimers(1); // t = 120ms -> coalesces into transparent collapse spacer!
          const l120 = find(sbR9F2.render(), "files-list");
          const s120 = oldBlockStats(l120, assertValidVlist(l120, "R10 F2 fade t=120ms"));
          assert.ok(Math.abs(s120.h - 12974) < 0.05, `collapse starts at 12974 at 120ms, got ${s120.h} (R10 F2)`);
          assert.equal(s120.op, 0, "at 120ms old block is transparent collapse spacer (R10 F2 / Mut 1)");
          await r9f2Env.advanceTimers(50); // t = 170ms -> must still exist at ~12,382.98pt (NOT gone 90ms early!)
          const l170 = find(sbR9F2.render(), "files-list");
          const s170 = oldBlockStats(l170, assertValidVlist(l170, "R10 F2 fade t=170ms"));
          assert.ok(s170.exists && Math.abs(s170.h - 12382.98) < 0.1,
            `at 170ms old block holds ~12,382.98pt (not finished 90ms early), got ${s170.h} (R10 F2)`);
          await r9f2Env.advanceTimers(40); // t = 210ms -> reopened z settles (30+180) while old 260ms collapse still runs!
          const l210 = find(sbR9F2.render(), "files-list");
          const k210 = assertValidVlist(l210, "R11 Mut A settled-self t=210ms");
          const s210 = oldBlockStats(l210, k210);
          let childY210 = 0;
          const childIdx210 = k210.indexOf(`files-row-z/${newChildName}`);
          assert.ok(childIdx210 >= 0, "reopened z child is live at settlement t=210ms");
          for (let i = 0; i < childIdx210; i++) childY210 += l210.vlistSizes[i];
          assert.ok(Math.abs(childY210 - 31) < 0.05,
            `settled reopened z child stays pinned at y=31 while old collapse trails below (got ${childY210}) (R11 Mut A)`);
          assert.ok(s210.exists && s210.h > 9000,
            `old collapse spacer remains active below settled z at 210ms (${s210.h}) (R11 Mut A)`);
          await r9f2Env.advanceTimers(49); // t = 259ms
          const l259 = find(sbR9F2.render(), "files-list");
          const s259 = oldBlockStats(l259, assertValidVlist(l259, "R10 F2 fade t=259ms"));
          assert.ok(s259.exists && s259.h > 200, `at 259ms old block still collapsing (${s259.h}) (R10 F2)`);
          await r9f2Env.advanceTimers(1); // t = 260ms -> retires cleanly at original deadline!
          const l260 = find(sbR9F2.render(), "files-list");
          const s260 = oldBlockStats(l260, assertValidVlist(l260, "R10 F2 fade t=260ms"));
          assert.equal(s260.exists, false, "at 260ms old block retires at exact original deadline (R10 F2)");
        } else {
          // collapse-130ms: currently at elapsed = 145ms from original removal prime.
          await r9f2Env.advanceTimers(60); // t = 205ms -> exact original easing 10,070.34pt
          const l205 = find(sbR9F2.render(), "files-list");
          const s205 = oldBlockStats(l205, assertValidVlist(l205, "R10 F2 collapse t=205ms"));
          assert.ok(s205.exists && Math.abs(s205.h - 10070.34) < 0.1,
            `transfer during collapse preserves original easing (~10,070.34pt at 205ms, got ${s205.h}) (R10 F2)`);
          await r9f2Env.advanceTimers(54); // t = 259ms
          const l259 = find(sbR9F2.render(), "files-list");
          const s259 = oldBlockStats(l259, assertValidVlist(l259, "R10 F2 collapse t=259ms"));
          assert.ok(s259.exists && s259.h > 200, `collapse transfer still present at 259ms (${s259.h}) (R10 F2)`);
          await r9f2Env.advanceTimers(1); // t = 260ms
          const l260 = find(sbR9F2.render(), "files-list");
          const s260 = oldBlockStats(l260, assertValidVlist(l260, "R10 F2 collapse t=260ms"));
          assert.equal(s260.exists, false, "collapse transfer retires cleanly at 260ms (R10 F2)");
        }
        await r9f2Env.advanceTimers(200);
        const r9f2FinalList = find(sbR9F2.render(), "files-list");
        assertValidVlist(r9f2FinalList, `R9 F2(${timing},${childMode}) settled`);
        assert.equal(sumSizes(r9f2FinalList.vlistSizes), 85);
        assert.equal(sbR9F2.view.disclosures.size, 0);
        await sbR9F2.close();
      }
    }

    // (d2b) R11 Finding 3 (Low): transferred 100ms reduced-motion fade evaluates on its own 100ms curve
    // even when Reduce Motion is disabled before recreating & opening z!
    {
      const sfKids = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
      let sfRoot = [["d", "z"], ["f", "after.txt"]];
      let sfZ = sfKids;
      const sfEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", sfRoot);
            if (args.at(-1) === "/repo/z") return makeListing("/repo/z", sfZ);
          }
          return ok("");
        },
      });
      const sbSf = await sfEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sfEnv.store.set("echo.system", { reduceMotion: true });
      sbSf.render();
      sbSf.view.toggleFolder("z", sbSf.cx);
      await flushMicrotasks(12);
      sbSf.render();
      await sbSf.pumpLayout();
      await sfEnv.advanceTimers(300);
      sbSf.render();

      sfRoot = [["f", "after.txt"]];
      sfZ = [];
      sbSf.view.refresh(sbSf.cx, true);
      await flushMicrotasks(12);
      sbSf.render();
      await sbSf.pumpLayout(); // primes 100ms reduced-motion fade + 140ms collapse (retires at 240ms)
      await sfEnv.advanceTimers(85);
      sfEnv.store.set("echo.system", { reduceMotion: false });
      await sfEnv.advanceTimers(5); // t = 90ms

      sfRoot = [["d", "z"], ["f", "after.txt"]];
      sfZ = [["f", "fresh.txt"]];
      sbSf.view.refresh(sbSf.cx, true);
      await flushMicrotasks(12);
      sbSf.render();
      await sbSf.pumpLayout();
      sbSf.view.toggleFolder("z", sbSf.cx);
      await flushMicrotasks(12);

      const sfGhostStats = (list, keys) => {
        let h = 0, firstIdx = -1;
        for (let i = 0; i < keys.length; i++) {
          if (!keys[i].startsWith("files-ghost-")) continue;
          h += list.vlistSizes[i];
          if (firstIdx < 0) firstIdx = i;
        }
        let op = null;
        if (firstIdx >= 0) {
          const node = list.vlistRender({ start: firstIdx, end: firstIdx + 1 })[0];
          op = node.childrenList.length === 0 ? 0 : (node.styles.opacity?.[0] ?? 1);
        }
        return { h, op, exists: firstIdx >= 0 };
      };
      const sf90List = find(sbSf.render(), "files-list");
      const sf90 = sfGhostStats(sf90List, assertValidVlist(sf90List, "R11 F3 shortfade t=90ms"));
      assert.ok(Math.abs(sf90.h - 12974) < 0.05, `R11 F3 height holds 12974 at 90ms, got ${sf90.h}`);
      assert.ok(Math.abs(sf90.op - 0.271) < 0.001, `R11 F3 100ms fade curve gives 0.271 at 90ms (not 0.578), got ${sf90.op}`);
      await sbSf.pumpLayout();

      await sfEnv.advanceTimers(9); // t = 99ms
      const sf99List = find(sbSf.render(), "files-list");
      const sf99 = sfGhostStats(sf99List, assertValidVlist(sf99List, "R11 F3 shortfade t=99ms"));
      assert.ok(Math.abs(sf99.h - 12974) < 0.05, `R11 F3 height holds 12974 at 99ms, got ${sf99.h}`);
      assert.ok(Math.abs(sf99.op - 0.029701) < 0.001, `R11 F3 100ms fade curve gives 0.029701 at 99ms (not 0.438), got ${sf99.op}`);

      await sfEnv.advanceTimers(1); // t = 100ms -> collapses as transparent spacer
      const sf100List = find(sbSf.render(), "files-list");
      const sf100 = sfGhostStats(sf100List, assertValidVlist(sf100List, "R11 F3 shortfade t=100ms"));
      assert.ok(Math.abs(sf100.h - 12974) < 0.05, `R11 F3 collapse starts at 12974 at 100ms, got ${sf100.h}`);
      assert.equal(sf100.op, 0, "R11 F3 transparent collapse spacer at 100ms");

      await sfEnv.advanceTimers(139); // t = 239ms
      const sf239List = find(sbSf.render(), "files-list");
      const sf239 = sfGhostStats(sf239List, assertValidVlist(sf239List, "R11 F3 shortfade t=239ms"));
      assert.ok(sf239.exists && sf239.h > 100, `R11 F3 still collapsing at 239ms (${sf239.h})`);

      await sfEnv.advanceTimers(1); // t = 240ms -> exact retirement!
      const sf240List = find(sbSf.render(), "files-list");
      const sf240 = sfGhostStats(sf240List, assertValidVlist(sf240List, "R11 F3 shortfade t=240ms"));
      assert.equal(sf240.exists, false, "R11 F3 transferred reduced fade retires cleanly at 240ms");

      await sfEnv.advanceTimers(100);
      assert.equal(sumSizes(find(sbSf.render(), "files-list").vlistSizes), 85);
      await sbSf.close();
    }

    // (d2c) R12 Gap 1: rowEffectOpacity honors recorded 100ms reduced-motion fade duration when Reduce Motion
    // is switched off at 90ms and the parent folder folds (both ordinary removal 0.271 and addition 0.999)!
    for (const mode of ["remove", "add"]) {
      let rfP = mode === "remove" ? [["f", "a.txt"], ["f", "b.txt"]] : [["f", "b.txt"]];
      const rfEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", [["d", "p"], ["f", "after.txt"]]);
            if (args.at(-1) === "/repo/p") return makeListing("/repo/p", rfP);
          }
          return ok("");
        },
      });
      const sbRf = await rfEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbRf.render();
      sbRf.view.toggleFolder("p", sbRf.cx);
      await flushMicrotasks(12);
      sbRf.render();
      await sbRf.pumpLayout();
      await rfEnv.advanceTimers(300);
      sbRf.render();

      rfEnv.store.set("echo.system", { reduceMotion: true });
      sbRf.render();
      rfP = mode === "remove" ? [["f", "b.txt"]] : [["f", "a.txt"], ["f", "b.txt"]];
      sbRf.view.refresh(sbRf.cx, true);
      await flushMicrotasks(12);
      sbRf.render();
      await sbRf.pumpLayout(); // primes 100ms reduced-motion fade
      await rfEnv.advanceTimers(90);
      rfEnv.store.set("echo.system", { reduceMotion: false });
      sbRf.view.toggleFolder("p", sbRf.cx); // fold parent at 90ms -> snapshots child via rowEffectOpacity!
      const rfList = find(sbRf.render(), "files-list");
      const rfKeys = assertValidVlist(rfList, `R12 rowEffectOpacity(${mode}) fold at 90ms`);
      const ghostIdx = rfKeys.findIndex(k => k.endsWith("-p/a.txt"));
      assert.ok(ghostIdx >= 0, `R12 rowEffectOpacity(${mode}) ghost for p/a.txt present on fold frame`);
      const ghostOp = rfList.vlistRender({ start: ghostIdx, end: ghostIdx + 1 })[0].styles.opacity?.[0] ?? 1;
      const expectedOp = mode === "remove" ? 0.271 : 0.999;
      assert.ok(Math.abs(ghostOp - expectedOp) < 0.001,
        `R12 rowEffectOpacity(${mode}) 100ms curve gives ${expectedOp} at 90ms, got ${ghostOp}`);
      await sbRf.close();
    }

    // (d3) R10 Mutation 5 (exact single-line anchorBeforeKey): deleting a newly reopened z again at +20ms
    // after opening preceding `a` AND inserting a brand-new preceding directory `b` between `a` and `z`
    // must reassign `childPhase.anchorBeforeKey` so `b` stays ahead of the 499 old ghosts (index 2, not 501)!
    {
      const r10m5Kids = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
      let r10m5Root = [["d", "a"], ["d", "z"], ["f", "after"]];
      let r10m5Z = r10m5Kids;
      const r10m5Env = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", r10m5Root);
            if (args.at(-1) === "/repo/a") return makeListing("/repo/a", [["f", "a0"]]);
            if (args.at(-1) === "/repo/b") return makeListing("/repo/b", []);
            if (args.at(-1) === "/repo/z") return makeListing("/repo/z", r10m5Z);
          }
          return ok("");
        },
      });
      const sbR10M5 = await r10m5Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbR10M5.render();
      sbR10M5.view.toggleFolder("z", sbR10M5.cx);
      await flushMicrotasks(12);
      sbR10M5.render();
      await sbR10M5.pumpLayout();
      await r10m5Env.advanceTimers(300);
      sbR10M5.render();
      r10m5Root = [["d", "a"], ["f", "after"]];
      r10m5Z = [];
      sbR10M5.view.refresh(sbR10M5.cx, true);
      await flushMicrotasks(12);
      sbR10M5.render();
      await sbR10M5.pumpLayout();
      await r10m5Env.advanceTimers(25);
      r10m5Root = [["d", "a"], ["d", "z"], ["f", "after"]];
      r10m5Z = [["f", "fresh.txt"]];
      sbR10M5.view.refresh(sbR10M5.cx, true);
      await flushMicrotasks(12);
      sbR10M5.render();
      await sbR10M5.pumpLayout();
      await r10m5Env.advanceTimers(5);
      sbR10M5.render();
      sbR10M5.view.toggleFolder("z", sbR10M5.cx);
      await flushMicrotasks(12);
      sbR10M5.render();
      await sbR10M5.pumpLayout();
      await r10m5Env.advanceTimers(5);
      // Open preceding dir `a` AND insert a brand-new preceding dir `b` between `a` and `z`!
      sbR10M5.view.toggleFolder("a", sbR10M5.cx);
      await flushMicrotasks(12);
      sbR10M5.render();
      await sbR10M5.pumpLayout();
      await r10m5Env.advanceTimers(5);
      r10m5Root = [["d", "a"], ["d", "b"], ["d", "z"], ["f", "after"]];
      sbR10M5.view.refresh(sbR10M5.cx, true);
      await flushMicrotasks(12);
      sbR10M5.render();
      await sbR10M5.pumpLayout();
      await r10m5Env.advanceTimers(10);
      const m5PreList = find(sbR10M5.render(), "files-list");
      const m5PreKeys = assertValidVlist(m5PreList, "R10 Mut 5 pre-redelete");
      const yOfM5 = (list, keys, k) => {
        const idx = keys.indexOf(k);
        assert.ok(idx >= 0, `expected key ${k}`);
        let y = 0;
        for (let i = 0; i < idx; i++) y += list.vlistSizes[i];
        return { idx, y };
      };
      const m5PreA0 = yOfM5(m5PreList, m5PreKeys, "files-row-a/a0");
      const m5PreB = yOfM5(m5PreList, m5PreKeys, "files-row-b");
      const m5PreAfter = yOfM5(m5PreList, m5PreKeys, "files-row-after");
      // Delete reopened z again while transferred removals are anchored to z!
      r10m5Root = [["d", "a"], ["d", "b"], ["f", "after"]];
      r10m5Z = [];
      sbR10M5.view.refresh(sbR10M5.cx, true);
      await flushMicrotasks(12);
      const m5PostList = find(sbR10M5.render(), "files-list");
      const m5PostKeys = assertValidVlist(m5PostList, "R10 Mut 5 post-redelete");
      const m5PostA0 = yOfM5(m5PostList, m5PostKeys, "files-row-a/a0");
      const m5PostB = yOfM5(m5PostList, m5PostKeys, "files-row-b");
      const m5PostAfter = yOfM5(m5PostList, m5PostKeys, "files-row-after");
      const newZGhostIdx = m5PostKeys.findIndex(k => k.startsWith("files-ghost-") && k.endsWith("-d-z"));
      const oldChildGhostIdx = m5PostKeys.findIndex(k => k.startsWith("files-ghost-") && k.endsWith("-z/c000.js"));
      assert.ok(m5PostB.idx < newZGhostIdx && newZGhostIdx < oldChildGhostIdx,
        `new preceding sibling b must stay ahead of new z ghost and old transferred children (b=${m5PostB.idx}, newZ=${newZGhostIdx}, oldC0=${oldChildGhostIdx}) (R10 Mut 5 exact)`);
      assert.ok(Math.abs(m5PostB.y - m5PreB.y) < 0.5,
        `re-deleting reopened z must keep new preceding b pinned (${m5PreB.y} -> ${m5PostB.y}) (R10 Mut 5 exact)`);
      assert.ok(Math.abs(m5PostA0.y - m5PreA0.y) < 0.5,
        `re-deleting reopened z must keep preceding a/a0 pinned (${m5PreA0.y} -> ${m5PostA0.y}) (R10 Mut 5)`);
      assert.ok(m5PreAfter.y > 12000 && Math.abs(m5PostAfter.y - m5PreAfter.y) < 0.5,
        `re-deleting reopened z must keep trailing after pinned (${m5PreAfter.y} -> ${m5PostAfter.y}) (R10 Mut 5)`);
      await r10m5Env.advanceTimers(300);
      assertValidVlist(find(sbR10M5.render(), "files-list"), "R10 Mut 5 settled");
      await sbR10M5.close();
    }

    // (d4) R11 Mut B: folding outer `p` 20ms after reopening recreated settled `p/z` must include
    // transferred `fxRuns` in `p`'s closing snapshot (~14,099pt, not 127pt)!
    {
      const mbKids = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
      let mbP = [["d", "z"]];
      let mbPZ = mbKids;
      const mbEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", [["d", "p"], ["f", "after"]]);
            if (args.at(-1) === "/repo/p") return makeListing("/repo/p", mbP);
            if (args.at(-1) === "/repo/p/z") return makeListing("/repo/p/z", mbPZ);
          }
          return ok("");
        },
      });
      const sbMb = await mbEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbMb.render();
      sbMb.view.toggleFolder("p", sbMb.cx);
      await flushMicrotasks(12);
      sbMb.render();
      await sbMb.pumpLayout();
      await mbEnv.advanceTimers(300);
      sbMb.render();
      sbMb.view.toggleFolder("p/z", sbMb.cx);
      await flushMicrotasks(12);
      sbMb.render();
      await sbMb.pumpLayout();
      await mbEnv.advanceTimers(300);
      sbMb.render();

      mbP = [];
      mbPZ = [];
      sbMb.view.refresh(sbMb.cx, true);
      await flushMicrotasks(12);
      sbMb.render();
      await sbMb.pumpLayout();
      await mbEnv.advanceTimers(25);

      mbP = [["d", "z"]];
      mbPZ = [["f", "fresh.txt"]];
      sbMb.view.refresh(sbMb.cx, true);
      await flushMicrotasks(12);
      sbMb.render();
      await sbMb.pumpLayout();
      await mbEnv.advanceTimers(5);

      sbMb.render();
      sbMb.view.toggleFolder("p/z", sbMb.cx);
      await flushMicrotasks(12);
      sbMb.render();
      await sbMb.pumpLayout();
      await mbEnv.advanceTimers(20);

      const mbPreH = sumSizes(find(sbMb.render(), "files-list").vlistSizes);
      assert.ok(mbPreH > 13000, `R11 Mut B pre-fold height > 13,000pt (got ${mbPreH})`);
      sbMb.view.toggleFolder("p", sbMb.cx);
      const mbPostList = find(sbMb.render(), "files-list");
      assertValidVlist(mbPostList, "R11 Mut B outer fold");
      const mbPostH = sumSizes(mbPostList.vlistSizes);
      assert.ok(Math.abs(mbPostH - mbPreH) < 0.5 && mbPostH > 13000,
        `folding outer p after reopening p/z preserves transferred fxRuns height (${mbPreH} -> ${mbPostH}) (R11 Mut B)`);
      await sbMb.pumpLayout();
      await mbEnv.advanceTimers(400);
      assert.equal(sumSizes(find(sbMb.render(), "files-list").vlistSizes), 59);
      await sbMb.close();
    }

    // (d5) R11 Mut C: hiding 250 dotfiles, deleting the folder at 68ms, then recreating & reopening at 98ms
    // preserves resize-mode fxRuns (~11,571pt, not 6,972pt)!
    {
      const mcDotKids = Array.from({ length: 250 }, (_, i) => ["f", `.d${String(i).padStart(3, "0")}.js`]);
      const mcOrdKids = Array.from({ length: 249 }, (_, i) => ["f", `f${String(i).padStart(3, "0")}.js`]);
      let mcRoot = [["d", "z"], ["f", "after"]];
      let mcZ = [...mcDotKids, ...mcOrdKids];
      const mcEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", mcRoot);
            if (args.at(-1) === "/repo/z") return makeListing("/repo/z", mcZ);
          }
          return ok("");
        },
      });
      const sbMc = await mcEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      find(sbMc.render(), "files-hidden").handlers.on_click({}, sbMc.cx); // Show Hidden ON
      sbMc.render();
      sbMc.view.toggleFolder("z", sbMc.cx);
      await flushMicrotasks(12);
      sbMc.render();
      await sbMc.pumpLayout();
      await mcEnv.advanceTimers(300);
      sbMc.render();

      find(sbMc.render(), "files-hidden").handlers.on_click({}, sbMc.cx); // Show Hidden OFF (250 resize removals)
      sbMc.render();
      await sbMc.pumpLayout();
      await mcEnv.advanceTimers(68);

      mcRoot = [["f", "after"]];
      mcZ = [];
      sbMc.view.refresh(sbMc.cx, true);
      await flushMicrotasks(12);
      sbMc.render();
      await sbMc.pumpLayout();
      await mcEnv.advanceTimers(30); // t = 98ms

      mcRoot = [["d", "z"], ["f", "after"]];
      mcZ = [["f", "fresh.txt"]];
      sbMc.view.refresh(sbMc.cx, true);
      await flushMicrotasks(12);
      const mcPreOpenH = sumSizes(find(sbMc.render(), "files-list").vlistSizes);
      await sbMc.pumpLayout();
      sbMc.view.toggleFolder("z", sbMc.cx);
      await flushMicrotasks(12);
      const mcPostList = find(sbMc.render(), "files-list");
      const mcPostKeys = assertValidVlist(mcPostList, "R11 Mut C resize transfer reopen");
      const mcOldHeight = (list, keys) => {
        let h = 0;
        for (let i = 0; i < keys.length; i++) {
          if (keys[i].startsWith("files-ghost-")) h += list.vlistSizes[i];
        }
        return h;
      };
      const mcOldH = mcOldHeight(mcPostList, mcPostKeys);
      assert.ok(Math.abs(sumSizes(mcPostList.vlistSizes) - mcPreOpenH) < 0.5,
        `reopening z mid-resize-transfer preserves total height (${mcPreOpenH} -> ${sumSizes(mcPostList.vlistSizes)}) (R11 Mut C)`);
      assert.ok(mcOldH > 10000 && Math.abs(mcOldH - 10744.5) < 20,
        `transferred resize-mode fxRuns hold ~10,744.5pt (not 6,474pt), got ${mcOldH} (R11 Mut C)`);
      await sbMc.pumpLayout();
      // R12 Gap 2: phase must retire at maxDeadline (328ms), NOT first run's 140ms deadline!
      await mcEnv.advanceTimers(42); // t = 140ms -> 250 resize dotfiles expire; 249 ordinary departures STILL hold 6,474pt!
      const mc140List = find(sbMc.render(), "files-list");
      const mc140OldH = mcOldHeight(mc140List, assertValidVlist(mc140List, "R12 Gap 2 t=140ms"));
      assert.ok(Math.abs(mc140OldH - 6474) < 0.5,
        `at 140ms after first resize run expires, 249 ordinary departures still hold 6,474pt (got ${mc140OldH}) (R12 Gap 2)`);
      await mcEnv.advanceTimers(187); // t = 327ms -> still collapsing
      const mc327List = find(sbMc.render(), "files-list");
      const mc327OldH = mcOldHeight(mc327List, assertValidVlist(mc327List, "R12 Gap 2 t=327ms"));
      assert.ok(mc327OldH > 100, `second ordinary run still collapsing at 327ms (got ${mc327OldH}) (R12 Gap 2)`);
      await mcEnv.advanceTimers(1); // t = 328ms -> retires cleanly at maxDeadline
      const mc328List = find(sbMc.render(), "files-list");
      const mc328OldH = mcOldHeight(mc328List, assertValidVlist(mc328List, "R12 Gap 2 t=328ms"));
      assert.equal(mc328OldH, 0, "transferred multi-run block retires at 328ms maxDeadline (R12 Gap 2)");
      await mcEnv.advanceTimers(100);
      assert.equal(sumSizes(find(sbMc.render(), "files-list").vlistSizes), 85);
      await sbMc.close();
    }

    // (d5b) R12 Gap 2 companion: two staggered ordinary-fade batches (t=0 and t=68ms) transferred on reopen
    // must retain ~6,023.65pt at t=260ms (after batch 1 retires) and finish cleanly at t=328ms!
    {
      const b1Kids = Array.from({ length: 250 }, (_, i) => ["f", `a${String(i).padStart(3, "0")}.js`]);
      const b2Kids = Array.from({ length: 249 }, (_, i) => ["f", `b${String(i).padStart(3, "0")}.js`]);
      let bfRoot = [["d", "z"], ["f", "after"]];
      let bfZ = [...b1Kids, ...b2Kids];
      const bfEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", bfRoot);
            if (args.at(-1) === "/repo/z") return makeListing("/repo/z", bfZ);
          }
          return ok("");
        },
      });
      const sbBf = await bfEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbBf.render();
      sbBf.view.toggleFolder("z", sbBf.cx);
      await flushMicrotasks(12);
      sbBf.render();
      await sbBf.pumpLayout();
      await bfEnv.advanceTimers(300);
      sbBf.render();

      // Batch 1 at t=0 (retires at 260ms)
      bfZ = [...b2Kids];
      sbBf.view.refresh(sbBf.cx, true);
      await flushMicrotasks(12);
      sbBf.render();
      await sbBf.pumpLayout();
      await bfEnv.advanceTimers(68);

      // Batch 2 at t=68ms (retires at 328ms)
      bfRoot = [["f", "after"]];
      bfZ = [];
      sbBf.view.refresh(sbBf.cx, true);
      await flushMicrotasks(12);
      sbBf.render();
      await sbBf.pumpLayout();
      await bfEnv.advanceTimers(30); // t = 98ms

      bfRoot = [["d", "z"], ["f", "after"]];
      bfZ = [["f", "fresh.txt"]];
      sbBf.view.refresh(sbBf.cx, true);
      await flushMicrotasks(12);
      sbBf.render();
      await sbBf.pumpLayout();
      sbBf.view.toggleFolder("z", sbBf.cx);
      await flushMicrotasks(12);
      sbBf.render();
      await sbBf.pumpLayout();

      const bfOldHeight = (list, keys) => {
        let h = 0;
        for (let i = 0; i < keys.length; i++) {
          if (keys[i].startsWith("files-ghost-")) h += list.vlistSizes[i];
        }
        return h;
      };
      await bfEnv.advanceTimers(162); // t = 260ms -> batch 1 retired; batch 2 still holds ~6,023.65pt!
      const bf260List = find(sbBf.render(), "files-list");
      const bf260OldH = bfOldHeight(bf260List, assertValidVlist(bf260List, "R12 Gap 2 two-fade t=260ms"));
      assert.ok(Math.abs(bf260OldH - 5593.39) < 0.2,
        `two staggered ordinary-fade batches retain ~5,593.39pt at 260ms (got ${bf260OldH}) (R12 Gap 2)`);
      await bfEnv.advanceTimers(68); // t = 328ms -> batch 2 retires cleanly!
      const bf328List = find(sbBf.render(), "files-list");
      const bf328OldH = bfOldHeight(bf328List, assertValidVlist(bf328List, "R12 Gap 2 two-fade t=328ms"));
      assert.equal(bf328OldH, 0, "two staggered ordinary-fade batches retire cleanly at 328ms (R12 Gap 2)");
      await sbBf.close();
    }

    // (d6) R11 Mut D: re-deleting the sole root reopened folder keeps files-list mounted (NOT files-empty!)
    // at +145ms when z's own ghost exit has finished but the transferred collapse spacer still runs (~11,830pt)!
    {
      const mdKids = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
      let mdRoot = [["d", "z"]];
      let mdZ = mdKids;
      const mdEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", mdRoot);
            if (args.at(-1) === "/repo/z") return makeListing("/repo/z", mdZ);
          }
          return ok("");
        },
      });
      const sbMd = await mdEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbMd.render();
      sbMd.view.toggleFolder("z", sbMd.cx);
      await flushMicrotasks(12);
      sbMd.render();
      await sbMd.pumpLayout();
      await mdEnv.advanceTimers(300);
      sbMd.render();

      mdRoot = [];
      mdZ = [];
      sbMd.view.refresh(sbMd.cx, true);
      await flushMicrotasks(12);
      sbMd.render();
      await sbMd.pumpLayout();
      await mdEnv.advanceTimers(25);

      mdRoot = [["d", "z"]];
      mdZ = [["f", "fresh.txt"]];
      sbMd.view.refresh(sbMd.cx, true);
      await flushMicrotasks(12);
      sbMd.render();
      await sbMd.pumpLayout();
      await mdEnv.advanceTimers(5);

      sbMd.render();
      sbMd.view.toggleFolder("z", sbMd.cx);
      await flushMicrotasks(12);
      sbMd.render();
      await sbMd.pumpLayout();
      await mdEnv.advanceTimers(20);

      // Re-delete sole root folder `z` -> root is now completely empty!
      mdRoot = [];
      mdZ = [];
      sbMd.view.refresh(sbMd.cx, true);
      await flushMicrotasks(12);
      sbMd.render();
      await sbMd.pumpLayout();
      await mdEnv.advanceTimers(145); // z's own 140ms exit finished; old 260ms collapse still has 65ms left!

      const mdFrame = sbMd.render();
      const mdList = find(mdFrame, "files-list");
      assert.ok(mdList, "files-list must stay mounted for active transferred fxRuns collapse spacer (not files-empty) (R11 Mut D)");
      assert.equal(find(mdFrame, "files-empty"), null, "files-empty must NOT replace active fxRuns collapse spacer (R11 Mut D)");
      assertValidVlist(mdList, "R11 Mut D sole-root collapse spacer at +145ms");
      const mdH = sumSizes(mdList.vlistSizes);
      assert.ok(mdH > 10000, `sole-root transferred collapse spacer retains >10,000pt at +145ms (got ${mdH}) (R11 Mut D)`);

      await mdEnv.advanceTimers(100); // all detached runs retired
      const mdEmptyFrame = sbMd.render();
      assert.ok(find(mdEmptyFrame, "files-empty"), "files-empty appears once transferred collapse spacer retires (R11 Mut D)");
      await sbMd.close();
    }

    // (e) R8 Finding 3 (Medium) + nested R8 Finding 4 (Low):
    // Second filesystem change on partially revealed replacement file (delete at 110ms for 1 & 499 children,
    // or revert file->dir at 35ms) must retarget smoothly with zero height jump, and nested replacement also
    // emits exactly 1 layout prime!
    for (const cfg of [
      { name: "delete-1child-110", kids: 1, waitMs: 110, nextRoot: [["f", "after.txt"]], finalH: 33 },
      { name: "delete-499child-110", kids: 499, waitMs: 110, nextRoot: [["f", "after.txt"]], finalH: 33 },
      { name: "revert-dir-35", kids: 499, waitMs: 35, nextRoot: [["d", "p"], ["f", "after.txt"]], finalH: 59 },
    ]) {
      let r8f3Root = [["d", "p"], ["f", "after.txt"]];
      const r8f3Kids = Array.from({ length: cfg.kids }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
      const r8f3Env = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", r8f3Root);
            if (args.at(-1) === "/repo/p") return makeListing("/repo/p", r8f3Kids);
          }
          return ok("");
        },
      });
      const sbR8F3 = await r8f3Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbR8F3.render();
      sbR8F3.view.toggleFolder("p", sbR8F3.cx);
      await flushMicrotasks(12);
      sbR8F3.render();
      await sbR8F3.pumpLayout();
      await r8f3Env.advanceTimers(25);
      sbR8F3.render();
      // Step 1: dir p -> file p
      r8f3Root = [["f", "p"], ["f", "after.txt"]];
      sbR8F3.view.refresh(sbR8F3.cx, true);
      await flushMicrotasks(12);
      assertValidVlist(find(sbR8F3.render(), "files-list"), `R8 F3(${cfg.name}) replace commit`);
      await sbR8F3.pumpLayout();
      await r8f3Env.advanceTimers(cfg.waitMs);
      const preSecondList = find(sbR8F3.render(), "files-list");
      const preSecondH = sumSizes(preSecondList.vlistSizes);
      // Step 2: delete replacement file p OR flip it back to dir p!
      r8f3Root = cfg.nextRoot;
      sbR8F3.view.refresh(sbR8F3.cx, true);
      await flushMicrotasks(12);
      const postSecondList = find(sbR8F3.render(), "files-list");
      const postSecondKeys = assertValidVlist(postSecondList, `R8 F3(${cfg.name}) second commit`);
      const postSecondH = sumSizes(postSecondList.vlistSizes);
      assert.ok(Math.abs(postSecondH - preSecondH) < 0.5,
        `second fs change (${cfg.name}) must hold exact extent (${preSecondH} -> ${postSecondH}) (R8 F3)`);
      if (cfg.name === "revert-dir-35") {
        // R9 Mutation 2: detached replacement file ghost preserves its exact 35ms opacity (~0.015625, not 1)!
        const fileGhostIdx = postSecondKeys.findIndex(k => k.startsWith("files-ghost-") && k.endsWith("-p") && !k.endsWith("-d-p"));
        assert.ok(fileGhostIdx >= 0, "detached replacement file ghost exists on revert commit (R9 Mut 2)");
        const fileGhostOp = postSecondList.vlistRender({ start: fileGhostIdx, end: fileGhostIdx + 1 })[0].styles.opacity?.[0] ?? 1;
        assert.ok(Math.abs(fileGhostOp - 0.015625) < 0.005,
          `detached replacement file ghost keeps 0.015625 opacity across revert, got ${fileGhostOp} (R9 Mut 2)`);
      }
      await sbR8F3.pumpLayout();
      if (cfg.name === "revert-dir-35") {
        // R9 Mutation 3: 30ms into regrowth, returning directory has BOTH ~11.796pt height AND ~0.421296 opacity (not 1)!
        await r8f3Env.advanceTimers(30);
        const growList = find(sbR8F3.render(), "files-list");
        const growKeys = assertValidVlist(growList, "R8 F3 / R9 Mut 3 revert mid-grow");
        const pGrowIdx = growKeys.indexOf("files-row-p");
        assert.ok(pGrowIdx >= 0 && Math.abs(growList.vlistSizes[pGrowIdx] - 10.953704) < 0.1,
          `reverted dir p grows smoothly (~10.954pt at 30ms, got ${growList.vlistSizes[pGrowIdx]}) (R8 F3)`);
        const pGrowOp = growList.vlistRender({ start: pGrowIdx, end: pGrowIdx + 1 })[0].styles.opacity?.[0] ?? 1;
        assert.ok(Math.abs(pGrowOp - 0.421296) < 0.02,
          `reverted dir p starts from 0 opacity (~0.421296 at 30ms, got ${pGrowOp}) (R9 Mut 3)`);
      }
      await r8f3Env.advanceTimers(400);
      const settledF3 = find(sbR8F3.render(), "files-list");
      assertValidVlist(settledF3, `R8 F3(${cfg.name}) settled`);
      assert.equal(sumSizes(settledF3.vlistSizes), cfg.finalH, `R8 F3(${cfg.name}) settles at ${cfg.finalH}pt`);
      assert.equal(sbR8F3.view.disclosures.size, 0, `R8 F3(${cfg.name}) cleans up disclosures`);
      await sbR8F3.close();
    }

    // (e2) R9 Finding 1 (High) + R9 Mutation 1:
    // - Two listing commits before the next paint (dir p -> file p, then delete file p at 0ms or 7ms gap)
    //   must preserve unconsumed groupedKeys and NEVER create 500 duplicate RefreshRows removals (+14,000pt)!
    // - Rendered zero-height replacement (0-3ms) deleted or hidden must NOT add a 28pt removal!
    // - Hiding a replacement dotfile at 70ms must hold exact extent and preserve its 0.125 opacity (kills R9 Mut 1)!
    for (const gapMs of [0, 7]) {
      let coalRoot = [["d", "p"], ["f", "z.txt"]];
      const coalKids = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
      const coalEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", coalRoot);
            if (args.at(-1) === "/repo/p") return makeListing("/repo/p", coalKids);
          }
          return ok("");
        },
      });
      const sbCoal = await coalEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbCoal.render();
      sbCoal.view.toggleFolder("p", sbCoal.cx);
      await flushMicrotasks(12);
      sbCoal.render();
      await sbCoal.pumpLayout();
      await coalEnv.advanceTimers(25);
      const coalPreH = sumSizes(find(sbCoal.render(), "files-list").vlistSizes);
      // Commit 1: dir p -> file p (NO render before Commit 2!)
      coalRoot = [["f", "p"], ["f", "z.txt"]];
      sbCoal.view.refresh(sbCoal.cx, true);
      await flushMicrotasks(12);
      if (gapMs > 0) await coalEnv.advanceTimers(gapMs);
      // Commit 2: delete file p BEFORE paint!
      coalRoot = [["f", "z.txt"]];
      sbCoal.view.refresh(sbCoal.cx, true);
      await flushMicrotasks(12);
      const coalPostList = find(sbCoal.render(), "files-list");
      const coalPostKeys = assertValidVlist(coalPostList, `R9 F1 coalesced gap=${gapMs}ms`);
      const coalPostH = sumSizes(coalPostList.vlistSizes);
      assert.equal(
        coalPostKeys.filter(k => k.startsWith("files-departing-p")).length,
        0,
        `coalesced replace+delete (gap=${gapMs}ms) must not emit duplicate RefreshRows departures (R9 F1)`,
      );
      if (gapMs === 0) {
        assert.ok(Math.abs(coalPostH - coalPreH) < 0.5,
          `coalesced replace+delete at same tick holds extent (${coalPreH} -> ${coalPostH}) (R9 F1)`);
      } else {
        assert.ok(coalPostH <= coalPreH + 0.5 && coalPostH > 4000,
          `coalesced replace+delete at +7ms stays continuous without +14,000pt spike (${coalPreH} -> ${coalPostH}) (R9 F1)`);
      }
      await sbCoal.pumpLayout();
      await coalEnv.advanceTimers(300);
      const coalFinal = find(sbCoal.render(), "files-list");
      assertValidVlist(coalFinal, `R9 F1 coalesced gap=${gapMs}ms settled`);
      assert.equal(sumSizes(coalFinal.vlistSizes), 33);
      assert.equal(sbCoal.view.disclosures.size, 0);
      await sbCoal.close();
    }
    for (const seedCase of ["delete-0ms", "delete-3ms", "hide-dot-2ms", "hide-dot-70ms"]) {
      const isDot = seedCase.includes("dot");
      const targetName = isDot ? ".p" : "p";
      let seedRoot = [["d", targetName], ["f", "z.txt"]];
      const seedKids = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
      const seedEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", seedRoot);
            if (args.at(-1) === `/repo/${targetName}`) return makeListing(`/repo/${targetName}`, seedKids);
          }
          return ok("");
        },
      });
      const sbSeed = await seedEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      if (isDot) {
        seedEnv.store.set("echo.system", { reduceMotion: true });
        find(sbSeed.render(), "files-hidden").handlers.on_click({}, sbSeed.cx);
        sbSeed.render();
        seedEnv.store.set("echo.system", { reduceMotion: false });
      }
      sbSeed.render();
      sbSeed.view.toggleFolder(targetName, sbSeed.cx);
      await flushMicrotasks(12);
      sbSeed.render();
      await sbSeed.pumpLayout();
      await seedEnv.advanceTimers(25);
      sbSeed.render();
      seedRoot = [["f", targetName], ["f", "z.txt"]];
      sbSeed.view.refresh(sbSeed.cx, true);
      await flushMicrotasks(12);
      sbSeed.render();
      await sbSeed.pumpLayout();
      const waitMs = seedCase.endsWith("-0ms") ? 0 : seedCase.endsWith("-2ms") ? 2 : seedCase.endsWith("-3ms") ? 3 : 70;
      if (waitMs > 0) await seedEnv.advanceTimers(waitMs);
      const seedPreFrame = sbSeed.render();
      const seedPreH = sumSizes(find(seedPreFrame, "files-list").vlistSizes);
      if (seedCase.startsWith("delete")) {
        seedRoot = [["f", "z.txt"]];
        sbSeed.view.refresh(sbSeed.cx, true);
        await flushMicrotasks(12);
      } else {
        find(seedPreFrame, "files-hidden").handlers.on_click({}, sbSeed.cx);
      }
      const seedPostList = find(sbSeed.render(), "files-list");
      const seedPostKeys = assertValidVlist(seedPostList, `R9 F1/Mut1 ${seedCase}`);
      const seedPostH = sumSizes(seedPostList.vlistSizes);
      assert.ok(Math.abs(seedPostH - seedPreH) < 0.5,
        `rendered replacement (${seedCase}) holds exact extent (${seedPreH} -> ${seedPostH}) (R9 F1 / R9 Mut 1)`);
      if (seedCase === "hide-dot-70ms") {
        const dotGhostIdx = seedPostKeys.findIndex(k => k.startsWith("files-ghost-") && k.endsWith(`-${targetName}`) && !k.endsWith(`-d-${targetName}`));
        assert.ok(dotGhostIdx >= 0, "hidden replacement dotfile at 70ms detaches its file ghost (R9 Mut 1)");
        const dotGhostOp = seedPostList.vlistRender({ start: dotGhostIdx, end: dotGhostIdx + 1 })[0].styles.opacity?.[0] ?? 1;
        assert.ok(Math.abs(dotGhostOp - 0.125) < 0.02,
          `hidden replacement dotfile ghost preserves 0.125 opacity, got ${dotGhostOp} (R9 Mut 1)`);
      }
      await sbSeed.pumpLayout();
      await seedEnv.advanceTimers(300);
      const seedFinal = find(sbSeed.render(), "files-list");
      assertValidVlist(seedFinal, `R9 F1/Mut1 ${seedCase} settled`);
      assert.equal(sumSizes(seedFinal.vlistSizes), 33);
      assert.equal(sbSeed.view.disclosures.size, 0);
      await sbSeed.close();
    }

    // (e3) R9 Finding 3 (High): replacing all 499 sibling names inside 10 expanded settled folders must NOT
    // scan quadratic O(N^2) prevOrder lookups (2,490,010 -> linear O(N) via precomputed anchor arrays & binary search)!
    {
      const bulkDirs = Array.from({ length: 10 }, (_, i) => `d${i}`);
      let bulkGen = 0;
      let bulkKids = Array.from({ length: 499 }, (_, i) => ["f", `g${bulkGen}_f${String(i).padStart(3, "0")}.js`]);
      const bulkEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            const target = args.at(-1);
            if (target === "/repo") return makeListing("/repo", bulkDirs.map(d => ["d", d]));
            return makeListing(target, bulkKids);
          }
          return ok("");
        },
      });
      const sbBulk = await bulkEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      bulkEnv.store.set("echo.system", { reduceMotion: true });
      for (const d of bulkDirs) {
        sbBulk.view.toggleFolder(d, sbBulk.cx);
        await flushMicrotasks(6);
      }
      sbBulk.render();
      bulkEnv.store.set("echo.system", { reduceMotion: false });
      sbBulk.render();
      bulkGen++;
      bulkKids = Array.from({ length: 499 }, (_, i) => ["f", `g${bulkGen}_f${String(i).padStart(3, "0")}.js`]);
      sbBulk.view.refresh(sbBulk.cx, true);
      await flushMicrotasks(24);
      const vmMapProto = Object.getPrototypeOf(sbBulk.view.entries);
      let bulkMapGets = 0;
      const origVmMapGet = vmMapProto.get;
      vmMapProto.get = function (...args) {
        bulkMapGets++;
        return origVmMapGet.apply(this, args);
      };
      let bulkList;
      try {
        bulkList = find(sbBulk.render(), "files-list");
      } finally {
        vmMapProto.get = origVmMapGet;
      }
      assertValidVlist(bulkList, "R9 F3 complete sibling replacement");
      assert.ok(bulkMapGets < 150000,
        `10x499 complete sibling replacement must stay linear (got ${bulkMapGets} VM Map.get calls, quadratic was >2,500,000) (R9 F3)`);
      await sbBulk.pumpLayout();
      await bulkEnv.advanceTimers(400);
      assertValidVlist(find(sbBulk.render(), "files-list"), "R9 F3 settled");
      await sbBulk.close();
    }

    // (f) Nested R8 Finding 4 (Low) + Bonus fuzz regression:
    // - Replacing nested opening directory p/q with file p/q inside settled p emits exactly 1 layout prime.
    // - Opening an earlier sibling `a` while a later opening sibling `b` has a fading
    // deletion `b/b0.js` must keep `b/b0.js` in order (forward prevOrder walk, no -26.6pt drop!)!
    {
      let nestPEntries = [["d", "q"], ["f", "sib.txt"]];
      const nestEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            const target = args.at(-1);
            if (target === "/repo") return makeListing("/repo", [["d", "p"]]);
            if (target === "/repo/p") return makeListing("/repo/p", nestPEntries);
            if (target === "/repo/p/q") return makeListing("/repo/p/q", [["f", "k0.js"], ["f", "k1.js"]]);
          }
          return ok("");
        },
      });
      const sbNest = await nestEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbNest.render();
      sbNest.view.toggleFolder("p", sbNest.cx);
      await flushMicrotasks(12);
      sbNest.render();
      await sbNest.pumpLayout();
      await nestEnv.advanceTimers(300);
      sbNest.render();
      sbNest.view.toggleFolder("p/q", sbNest.cx);
      await flushMicrotasks(12);
      sbNest.render();
      await sbNest.pumpLayout();
      await nestEnv.advanceTimers(25);
      sbNest.render();
      nestPEntries = [["f", "q"], ["f", "sib.txt"]];
      sbNest.view.refresh(sbNest.cx, true);
      await flushMicrotasks(12);
      const nestCommitFrame = sbNest.render();
      const nestPrimes = collectPrimeIds(nestCommitFrame);
      assert.equal(nestPrimes.length, 1,
        `nested dir->file replacement must emit exactly 1 layout prime, got ${JSON.stringify(nestPrimes)} (R8 F4)`);
      assertValidVlist(find(nestCommitFrame, "files-list"), "R8 F4 nested replace");
      await sbNest.close();

      let bEntries = [["d", "c"], ["f", ".b_hid"], ["f", "b0.js"], ["f", "b1.js"]];
      const fzEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            const target = args.at(-1);
            if (target === "/repo") return makeListing("/repo", [["d", "a"], ["d", "b"], ["f", "keep.txt"]]);
            if (target === "/repo/a") return makeListing("/repo/a", [["f", "a0.js"], ["f", "a1.js"], ["f", "a2.js"], ["f", "a3.js"], ["f", "a4.js"]]);
            if (target === "/repo/b") return makeListing("/repo/b", bEntries);
            if (target === "/repo/b/c") return makeListing("/repo/b/c", [["f", "c0.js"]]);
          }
          return ok("");
        },
      });
      const sbFz = await fzEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbFz.render();
      sbFz.view.toggleFolder("b", sbFz.cx);
      await flushMicrotasks(12);
      sbFz.render();
      await sbFz.pumpLayout();
      await fzEnv.advanceTimers(60);
      sbFz.render();
      // Delete b/b0.js while b is opening -> b/b0.js fades out via RefreshRows
      bEntries = [["d", "c"], ["f", ".b_hid"], ["f", "b1.js"]];
      sbFz.view.refresh(sbFz.cx, true);
      await flushMicrotasks(12);
      sbFz.render();
      await sbFz.pumpLayout();
      await fzEnv.advanceTimers(110);
      const preOpenAList = find(sbFz.render(), "files-list");
      const preOpenAH = sumSizes(preOpenAList.vlistSizes);
      // Now open earlier sibling `a` (shifts `b`'s index down past b/b0.js's stale RefreshRows position)!
      sbFz.view.toggleFolder("a", sbFz.cx);
      await flushMicrotasks(12);
      const postOpenAList = find(sbFz.render(), "files-list");
      const postOpenAKeys = assertValidVlist(postOpenAList, "forward prevOrder walk on opening earlier sibling");
      const postOpenAH = sumSizes(postOpenAList.vlistSizes);
      assert.ok(Math.abs(postOpenAH - preOpenAH) < 0.5,
        `opening earlier sibling a must not reorder b/b0.js or drop extent (${preOpenAH} -> ${postOpenAH})`);
      assert.ok(postOpenAKeys.indexOf("files-departing-b/b0.js") > postOpenAKeys.indexOf("files-row-b/c"),
        "b/b0.js stays after b/c after opening earlier sibling a");
      await sbFz.close();
    }
  }

  // R5 Finding 4 (Medium): interrupted child ENTRANCE (p/q 25ms into opening, 200 trailing siblings) -> close p -> 30ms -> reopen p!
  // Must preserve row path at y=6000 (p/s126, NOT p/q/x29!) AND opacity of p/q/x1 at y=90 (~0.35, NOT flashing to 0.99)!
  const entListings = {
    "/repo": [["d", "p"], ["f", "after.txt"]],
    "/repo/p": [
      ["d", "q"],
      ...Array.from({ length: 200 }, (_, i) => ["f", `s-${String(i).padStart(3, "0")}.js`]),
    ],
    "/repo/p/q": Array.from({ length: 500 }, (_, i) => ["f", `x-${String(i).padStart(3, "0")}.js`]),
  };
  const entEnv = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), entListings[args.at(-1)] ?? []);
      return ok("");
    },
  });
  const sbEnt = await entEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  entEnv.store.set("echo.system", { reduceMotion: true });
  sbEnt.view.toggleFolder("p", sbEnt.cx);
  await flushMicrotasks(12);
  sbEnt.render();
  entEnv.store.set("echo.system", { reduceMotion: false });
  sbEnt.render();
  sbEnt.view.toggleFolder("p/q", sbEnt.cx); // start OPENING p/q
  await flushMicrotasks(12);
  sbEnt.render();
  await sbEnt.pumpLayout();
  await entEnv.advanceTimers(25);
  sbEnt.view.toggleFolder("p", sbEnt.cx); // close p 25ms into q's entrance
  sbEnt.render();
  await sbEnt.pumpLayout();
  await entEnv.advanceTimers(30);
  const entPreList = find(sbEnt.render(), "files-list");
  const entPreH = sumSizes(entPreList.vlistSizes);
  const entPreAt90 = rowPathAtY(entPreList, 90);
  const entPreAt6000 = rowPathAtY(entPreList, 6000);
  assert.ok(entPreAt90.path.startsWith("p/q/x-"), `pre-reopen y=90 is p/q grandchild (${entPreAt90.path})`);
  assert.ok(entPreAt6000.path.startsWith("p/s-"), `pre-reopen y=6000 is trailing sibling (${entPreAt6000.path})`);
  const entPreOp90 = entPreList.vlistRender({ start: entPreAt90.index, end: entPreAt90.index + 1 })[0].styles.opacity?.[0] ?? 1;
  assert.ok(entPreOp90 < 0.5, `pre-reopen p/q child opacity reflects interrupted entrance (${entPreOp90})`);

  sbEnt.view.toggleFolder("p", sbEnt.cx); // reopen p!
  await flushMicrotasks(8);
  const entPostList = find(sbEnt.render(), "files-list");
  assertValidVlist(entPostList, "R5 F4: reopen after interrupted child entrance");
  assert.ok(Math.abs(sumSizes(entPostList.vlistSizes) - entPreH) < 1, "total height preserved");
  const entPostAt90 = rowPathAtY(entPostList, 90);
  const entPostAt6000 = rowPathAtY(entPostList, 6000);
  assert.equal(entPostAt90.path, entPreAt90.path, "y=90 keeps same row path");
  assert.equal(entPostAt90.yStart, entPreAt90.yStart, "y=90 keeps exact coordinate");
  assert.equal(entPostAt6000.path, entPreAt6000.path,
    `y=6000 keeps trailing sibling ${entPreAt6000.path} instead of jumping to ${entPostAt6000.path} (R5 F4)`);
  assert.equal(entPostAt6000.yStart, entPreAt6000.yStart, "y=6000 keeps exact coordinate");
  const entPostOp90 = entPostList.vlistRender({ start: entPostAt90.index, end: entPostAt90.index + 1 })[0].styles.opacity?.[0] ?? 1;
  assert.ok(Math.abs(entPostOp90 - entPreOp90) < 0.01,
    `y=90 child opacity stays continuous (${entPreOp90} -> ${entPostOp90}), no flash to 0.99 (R5 F4)`);
  await sbEnt.close();

  await sbShRev.close();

  await sb.close();
});

test("Files Show Hidden handles 499 dotfiles in a 160pt viewport with O(viewport) row builders, preserves order, and bounds parent close on seed", async () => {
  const flatDotfiles = Array.from({ length: 499 }, (_, i) => ["f", `.dot-${String(i).padStart(3, "0")}`]);
  const rootEntries = [...flatDotfiles, ["f", "ordinary.js"]];
  const env = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files" && args.at(-1) === "/repo") return makeListing("/repo", rootEntries);
      return ok("");
    },
  });
  const sb = await env.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);

  let rowBuilderCalls = 0;
  const origRow = sb.view.row;
  sb.view.row = function (...args) {
    rowBuilderCalls++;
    return origRow.apply(this, args);
  };

  const renderViewport = (label) => {
    const frame = sb.render();
    const list = find(frame, "files-list");
    const keys = assertValidVlist(list, label);
    const range = viewportRangeFor(list.vlistSizes, 160, 0);
    rowBuilderCalls = 0;
    const built = list.vlistRender(range);
    assert.ok(rowBuilderCalls <= 10, `${label}: 160pt viewport must invoke <=10 row builders, got ${rowBuilderCalls}`);
    assertZeroEventHandlers(built, label);
    return { frame, list, keys, range, built, totalHeight: sumSizes(list.vlistSizes) };
  };

  const initial = renderViewport("499 dotfiles hidden initially");
  assert.equal(initial.list.vlistCount, 3, "only ordinary.js + top/bottom spacers initially");

  // Toggle Show Hidden via normal header button (files-hidden)!
  find(initial.frame, "files-hidden").handlers.on_click({}, sb.cx);
  const addSeed = renderViewport("Show Hidden ON seed (499 dotfiles)");
  assert.ok(addSeed.keys.includes("files-row-ordinary.js"), "ordinary.js stays visible on seed");
  await sb.pumpLayout();
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(25);
  const addMid = renderViewport("Show Hidden ON mid-add 25ms");
  assert.ok(addMid.totalHeight > addSeed.totalHeight && addMid.totalHeight < 500 * 26,
    `mid-add height grows smoothly (${addMid.totalHeight})`);
  const ordIdx = addMid.keys.indexOf("files-row-ordinary.js");
  const lastDotIdx = addMid.keys.findLastIndex(k => k.startsWith("files-row-.dot-"));
  assert.ok(lastDotIdx > 0 && ordIdx > lastDotIdx,
    `ordinary.js (${ordIdx}) stays after revealed dotfiles (${lastDotIdx})`);

  // Mid-add reversal back to hidden: continuous height + <=10 row builders!
  find(addMid.frame, "files-hidden").handlers.on_click({}, sb.cx);
  const revHide = renderViewport("Show Hidden add->hide reversal");
  assert.ok(Math.abs(revHide.totalHeight - addMid.totalHeight) < 1,
    `bulk reversal maintains height continuity (${addMid.totalHeight} -> ${revHide.totalHeight})`);
  await sb.pumpLayout();
  await env.advanceTimers(220);

  // Toggle ON, settle completely (500 files), then toggle OFF and check seed + mid-hide + near-end hide!
  find(sb.render(), "files-hidden").handlers.on_click({}, sb.cx);
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(220);
  const settledOn = renderViewport("Show Hidden ON settled (500 files)");
  assert.equal(settledOn.list.vlistCount, 502, "all 500 entries + top/bottom spacers present when settled");

  find(settledOn.frame, "files-hidden").handlers.on_click({}, sb.cx);
  renderViewport("Show Hidden OFF seed (499 dotfiles)");
  await sb.pumpLayout();
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(50);
  const midHide = renderViewport("Show Hidden OFF mid-hide 50ms");
  assert.ok(midHide.totalHeight < settledOn.totalHeight && midHide.totalHeight > 50,
    `mid-hide height shrinks smoothly (${midHide.totalHeight})`);
  await env.advanceTimers(80);
  renderViewport("Show Hidden OFF near-end 130ms");
  await env.advanceTimers(100);
  const settledOff = renderViewport("Show Hidden OFF settled");
  assert.equal(settledOff.list.vlistCount, 3, "settled hide leaves only ordinary.js + spacers");
  await sb.close();

  // Also test two separate bulk dotfile runs separated by an intervening unaffected branch (DirMid/ordinary.js)
  // AND closing a parent folder containing 250 resizing dotfiles on seed frame!
  const multiListings = {
    "/repo": [["d", "DirA"], ["d", "DirMid"], ["d", "DirZ"]],
    "/repo/DirA": Array.from({ length: 250 }, (_, i) => ["f", `.a-${String(i).padStart(3, "0")}`]),
    "/repo/DirMid": [["f", "ordinary.js"]],
    "/repo/DirZ": Array.from({ length: 249 }, (_, i) => ["f", `.z-${String(i).padStart(3, "0")}`]),
  };
  const multiEnv = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), multiListings[args.at(-1)] ?? []);
      return ok("");
    },
  });
  const sbM = await multiEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  for (const dir of ["DirA", "DirMid", "DirZ"]) {
    sbM.view.folders.add(dir);
    sbM.view.entries.set(dir, multiListings[`/repo/${dir}`].map(([k, name]) => ({ name, dir: k === "d" })));
  }
  sbM.view.listingVersion++;
  let multiBuilds = 0;
  const origMultiRow = sbM.view.row;
  sbM.view.row = function (...args) {
    multiBuilds++;
    return origMultiRow.apply(this, args);
  };
  const mInit = sbM.render();
  const heightBeforeSeedClose = sumSizes(find(mInit, "files-list").vlistSizes);
  find(mInit, "files-hidden").handlers.on_click({}, sbM.cx);
  sbM.render();
  // R5 Finding 2 (High): closing all-dotfile folder DirA on the zero-height Show Hidden add seed
  // must keep unchanged height (NOT jump 63->14,035!), emit 0 DirA/* departures, leave 0 DirA/* effects,
  // and keep DirMid immediately adjacent after DirA!
  sbM.view.toggleFolder("DirA", sbM.cx);
  const closeOnSeedList = find(sbM.render(), "files-list");
  const closeOnSeedKeys = assertValidVlist(closeOnSeedList, "R5 F2: close all-dotfile DirA on Show Hidden seed");
  assert.equal(sumSizes(closeOnSeedList.vlistSizes), heightBeforeSeedClose,
    `closing all-dotfile folder on Show Hidden seed must keep exact height (${heightBeforeSeedClose} vs ${sumSizes(closeOnSeedList.vlistSizes)}) (R5 F2)`);
  assert.equal(closeOnSeedKeys.filter(k => k.includes("DirA/")).length, 0, "zero DirA/* departing slots emitted");
  assert.equal([...sbM.view.treeMotion.effects.keys()].filter(k => k.startsWith("DirA/")).length, 0,
    "zero DirA/* RefreshRows effects survive after closing on seed (R5 F2)");
  assert.equal(closeOnSeedKeys[closeOnSeedKeys.indexOf("files-row-DirA") + 1], "files-row-DirMid",
    "following sibling DirMid stays immediately adjacent after DirA");
  multiBuilds = 0;
  closeOnSeedList.vlistRender(viewportRangeFor(closeOnSeedList.vlistSizes, 160, 0));
  assert.ok(multiBuilds <= 10, `closing parent on bulk Show Hidden seed must build <=10 rows, got ${multiBuilds}`);

  // R5 Finding 1 (High): Show Hidden toggled DURING active disclosures (all 3 cases!):
  // Case 1a: normal folder opening (1 visible + 499 dotfiles), at 90ms enable Show Hidden -> NO jump 87.5 -> 12,313!
  // Case 1b: dotfolder opening (499 children), at 25ms disable Show Hidden -> NO jump 5,113 -> 14,035!
  // Case 1c: dotfolder closing (499 children), at 25ms disable Show Hidden -> NO drop 13,955 -> 63!
  const shDiscListings = {
    "/repo": [["d", "Normal"], ["d", ".DotDir"], ["f", "tail.txt"]],
    "/repo/Normal": [
      ["d", ".NestedDot"],
      ["f", "visible.js"],
      ...Array.from({ length: 499 }, (_, i) => ["f", `.hid-${String(i).padStart(3, "0")}`]),
    ],
    "/repo/Normal/.NestedDot": Array.from({ length: 120 }, (_, i) => ["f", `nd-${String(i).padStart(3, "0")}.js`]),
    "/repo/.DotDir": Array.from({ length: 499 }, (_, i) => ["f", `c-${String(i).padStart(3, "0")}.js`]),
  };
  const shDiscEnv = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), shDiscListings[args.at(-1)] ?? []);
      return ok("");
    },
  });
  const sbShDisc = await shDiscEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  let shDiscBuilds = 0;
  const origShDiscRow = sbShDisc.view.row;
  sbShDisc.view.row = function (...args) {
    shDiscBuilds++;
    return origShDiscRow.apply(this, args);
  };
  const checkShDiscViewport = (label) => {
    const f = sbShDisc.render();
    const l = find(f, "files-list");
    assertValidVlist(l, label);
    shDiscBuilds = 0;
    l.vlistRender(viewportRangeFor(l.vlistSizes, 160, 0));
    assert.ok(shDiscBuilds <= 10, `${label}: 160pt viewport must build <=10 rows, got ${shDiscBuilds}`);
    return { frame: f, list: l, h: sumSizes(l.vlistSizes) };
  };
  // Case 1a: open Normal (hidden OFF -> 1 child), at 90ms enable Show Hidden -> preserve height (~87.5, NOT 12,313)!
  sbShDisc.view.toggleFolder("Normal", sbShDisc.cx);
  await flushMicrotasks(12);
  sbShDisc.render();
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(90);
  const f1aBefore = checkShDiscViewport("R5 F1a before Show Hidden ON");
  find(f1aBefore.frame, "files-hidden").handlers.on_click({}, sbShDisc.cx);
  const f1aAfter = checkShDiscViewport("R5 F1a first frame after Show Hidden ON");
  // Allowing +28 for .DotDir row appearing at root (seed 0.001pt, so height change is < 1pt!).
  assert.ok(Math.abs(f1aAfter.h - f1aBefore.h) < 1,
    `Show Hidden ON at 90ms into Normal opening must NOT jump (${f1aBefore.h} -> ${f1aAfter.h}) (R5 F1a)`);
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(250);
  assert.ok(checkShDiscViewport("R5 F1a settled").h > 13000);

  // Close Normal cleanly; now test Case 1b (.DotDir opening, at 25ms disable Show Hidden -> NO jump 5,113 -> 14,035)!
  shDiscEnv.store.set("echo.system", { reduceMotion: true });
  sbShDisc.view.toggleFolder("Normal", sbShDisc.cx);
  sbShDisc.render();
  shDiscEnv.store.set("echo.system", { reduceMotion: false });
  sbShDisc.render();

  sbShDisc.view.toggleFolder(".DotDir", sbShDisc.cx);
  await flushMicrotasks(12);
  sbShDisc.render();
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(25);
  const f1bBefore = checkShDiscViewport("R5 F1b before Show Hidden OFF during .DotDir open");
  assert.ok(f1bBefore.h > 4000 && f1bBefore.h < 7000, `mid-open .DotDir height (${f1bBefore.h})`);
  find(f1bBefore.frame, "files-hidden").handlers.on_click({}, sbShDisc.cx);
  const f1bAfter = checkShDiscViewport("R5 F1b first frame after Show Hidden OFF");
  assert.ok(Math.abs(f1bAfter.h - f1bBefore.h) < 1,
    `Show Hidden OFF during .DotDir open must NOT jump to 14,035 (${f1bBefore.h} -> ${f1bAfter.h}) (R5 F1b)`);
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(220);
  const f1bSettled = checkShDiscViewport("R5 F1b settled");
  assert.equal(f1bSettled.list.vlistCount, 4, "settled hide leaves only top + Normal + tail.txt + bottom");

  // Case 1c: settle .DotDir open with Show Hidden ON, start closing .DotDir, at 25ms disable Show Hidden -> NO drop 13,955 -> 63!
  shDiscEnv.store.set("echo.system", { reduceMotion: true });
  find(sbShDisc.render(), "files-hidden").handlers.on_click({}, sbShDisc.cx);
  sbShDisc.render();
  shDiscEnv.store.set("echo.system", { reduceMotion: false });
  sbShDisc.render();
  sbShDisc.view.toggleFolder(".DotDir", sbShDisc.cx); // start closing .DotDir
  sbShDisc.render();
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(25);
  const f1cBefore = checkShDiscViewport("R5 F1c before Show Hidden OFF during .DotDir exit");
  assert.ok(f1cBefore.h > 12000, `mid-exit .DotDir height (${f1cBefore.h})`);
  find(f1cBefore.frame, "files-hidden").handlers.on_click({}, sbShDisc.cx);
  const f1cAfter = checkShDiscViewport("R5 F1c first frame after Show Hidden OFF");
  assert.ok(Math.abs(f1cAfter.h - f1cBefore.h) < 1,
    `Show Hidden OFF during .DotDir exit must NOT drop to 63 (${f1cBefore.h} -> ${f1cAfter.h}) (R5 F1c)`);
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(220);
  assert.equal(checkShDiscViewport("R5 F1c settled").list.vlistCount, 4);
  assert.equal(sbShDisc.view.disclosures.size, 0);

  // Case 1d: Normal opening WITH dotfiles shown (and nested Normal/.NestedDot opening) -> disable Show Hidden OFF:
  // must absorb nested dotfolder (zero duplicate keys, zero leaked RefreshRows effects under Normal/, exact height)!
  shDiscEnv.store.set("echo.system", { reduceMotion: true });
  find(sbShDisc.render(), "files-hidden").handlers.on_click({}, sbShDisc.cx); // Show Hidden ON
  sbShDisc.render();
  shDiscEnv.store.set("echo.system", { reduceMotion: false });
  sbShDisc.render();
  sbShDisc.view.toggleFolder("Normal", sbShDisc.cx);
  await flushMicrotasks(12);
  sbShDisc.render();
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(25);
  sbShDisc.view.toggleFolder("Normal/.NestedDot", sbShDisc.cx);
  await flushMicrotasks(12);
  sbShDisc.render();
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(15);
  const f1dBefore = checkShDiscViewport("R5 F1d before Show Hidden OFF with nested opening dotfolder");
  find(f1dBefore.frame, "files-hidden").handlers.on_click({}, sbShDisc.cx);
  const f1dAfter = checkShDiscViewport("R5 F1d after Show Hidden OFF");
  assert.ok(Math.abs(f1dAfter.h - f1dBefore.h) < 1,
    `Show Hidden OFF during Normal + Normal/.NestedDot open keeps exact height (${f1dBefore.h} -> ${f1dAfter.h})`);
  assert.equal([...sbShDisc.view.treeMotion.effects.keys()].filter(k => k.startsWith("Normal/")).length, 0,
    "zero leaked RefreshRows remove effects under Normal/ when Show Hidden turns OFF during opening");
  assert.equal(sbShDisc.view.disclosures.has("Normal/.NestedDot"), false,
    "nested dotfolder disclosure absorbed into opening parent Normal");
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(250);
  const f1dSettled = checkShDiscViewport("R5 F1d settled");
  assert.equal(f1dSettled.list.vlistCount, 5, "settled Normal keeps top + Normal + visible.js + tail.txt + bottom");

  // Case 1e: Normal settled open, Normal/.NestedDot mid-detached exit after Show Hidden OFF -> closing Normal absorbs detached child!
  shDiscEnv.store.set("echo.system", { reduceMotion: true });
  find(sbShDisc.render(), "files-hidden").handlers.on_click({}, sbShDisc.cx); // Show Hidden ON
  sbShDisc.render();
  if (sbShDisc.view.folders.has("Normal/.NestedDot")) sbShDisc.view.toggleFolder("Normal/.NestedDot", sbShDisc.cx);
  sbShDisc.render();
  shDiscEnv.store.set("echo.system", { reduceMotion: false });
  sbShDisc.render();
  sbShDisc.view.toggleFolder("Normal/.NestedDot", sbShDisc.cx);
  await flushMicrotasks(12);
  sbShDisc.render();
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(35);
  find(sbShDisc.render(), "files-hidden").handlers.on_click({}, sbShDisc.cx); // Normal/.NestedDot becomes detached exit!
  sbShDisc.render();
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(15);
  const f1eBefore = checkShDiscViewport("R5 F1e before closing Normal during detached child exit");
  assert.ok(sbShDisc.view.disclosures.get("Normal/.NestedDot")?.detached, "Normal/.NestedDot is detached exit");
  assert.ok(f1eBefore.h > 500, `detached child exit contributes visible height (${f1eBefore.h})`);
  sbShDisc.view.toggleFolder("Normal", sbShDisc.cx); // close parent Normal while child is mid-detached exit!
  const f1eAfter = checkShDiscViewport("R5 F1e after closing Normal");
  assert.ok(Math.abs(f1eAfter.h - f1eBefore.h) < 1,
    `closing Normal during detached child exit must preserve height (${f1eBefore.h} -> ${f1eAfter.h})`);
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(220);
  assert.equal(sbShDisc.view.disclosures.size, 0);

  // R6 Mutation 1: re-showing a detached dotfolder while partially revealed child still has fractional opacity
  // preserves that child's key, clipped extent, AND fractional opacity on the first frame!
  shDiscEnv.store.set("echo.system", { reduceMotion: true });
  find(sbShDisc.render(), "files-hidden").handlers.on_click({}, sbShDisc.cx); // Show Hidden ON
  sbShDisc.render();
  if (sbShDisc.view.folders.has(".DotDir")) sbShDisc.view.toggleFolder(".DotDir", sbShDisc.cx);
  sbShDisc.render();
  shDiscEnv.store.set("echo.system", { reduceMotion: false });
  sbShDisc.render();
  sbShDisc.view.toggleFolder(".DotDir", sbShDisc.cx);
  await flushMicrotasks(12);
  sbShDisc.render();
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(25);
  find(sbShDisc.render(), "files-hidden").handlers.on_click({}, sbShDisc.cx); // detach .DotDir
  sbShDisc.render();
  await sbShDisc.pumpLayout();
  await shDiscEnv.advanceTimers(60); // partially faded detached exit with visible children!
  const mut1Before = checkShDiscViewport("R6 Mut 1 before re-show");
  const mut1BeforeKeys = assertValidVlist(mut1Before.list, "R6 Mut 1 before keys");
  const mut1ChildIdxBefore = mut1BeforeKeys.findIndex(k => k.endsWith("-.DotDir/c-000.js"));
  assert.ok(mut1ChildIdxBefore >= 0, ".DotDir/c-000.js is visible in detached exit before re-show");
  const mut1ChildOpBefore = mut1Before.list.vlistRender({ start: mut1ChildIdxBefore, end: mut1ChildIdxBefore + 1 })[0].styles.opacity?.[0] ?? 1;
  assert.ok(mut1ChildOpBefore > 0.05 && mut1ChildOpBefore < 0.9, `fractional child opacity before re-show (${mut1ChildOpBefore})`);
  let mut1ChildYBefore = 0;
  for (let i = 0; i < mut1ChildIdxBefore; i++) mut1ChildYBefore += mut1Before.list.vlistSizes[i];
  find(mut1Before.frame, "files-hidden").handlers.on_click({}, sbShDisc.cx); // re-show .DotDir!
  const mut1After = checkShDiscViewport("R6 Mut 1 first frame after re-show");
  const mut1AfterKeys = assertValidVlist(mut1After.list, "R6 Mut 1 after keys");
  assert.ok(Math.abs(mut1After.h - mut1Before.h) < 1,
    `re-showing detached .DotDir preserves extent (${mut1Before.h} -> ${mut1After.h}) (R6 Mut 1)`);
  const mut1ChildIdxAfter = mut1AfterKeys.indexOf("files-row-.DotDir/c-000.js");
  assert.ok(mut1ChildIdxAfter >= 0, "re-shown .DotDir keeps live .DotDir/c-000.js on frame 0 (R6 Mut 1)");
  const mut1ChildOpAfter = mut1After.list.vlistRender({ start: mut1ChildIdxAfter, end: mut1ChildIdxAfter + 1 })[0].styles.opacity?.[0] ?? 1;
  assert.ok(Math.abs(mut1ChildOpAfter - mut1ChildOpBefore) < 0.005,
    `re-shown child keeps fractional opacity (${mut1ChildOpBefore} -> ${mut1ChildOpAfter}) (R6 Mut 1)`);
  let mut1ChildYAfter = 0;
  for (let i = 0; i < mut1ChildIdxAfter; i++) mut1ChildYAfter += mut1After.list.vlistSizes[i];
  assert.ok(Math.abs(mut1ChildYAfter - mut1ChildYBefore) < 0.5, "re-shown child keeps exact y coordinate");
  await sbShDisc.close();

  // R6 Finding 1 (High): hiding the ONLY listed dotfolder keeps the virtual list mounted through its exit
  // (no premature jump to files-empty, no stranded disclosure or timer), then enters files-empty cleanly!
  const soleListings = {
    "/repo": [["d", ".p"]],
    "/repo/.p": Array.from({ length: 499 }, (_, i) => ["f", `x-${String(i).padStart(3, "0")}.js`]),
  };
  const soleEnv = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), soleListings[args.at(-1)] ?? []);
      return ok("");
    },
  });
  const sbSole = await soleEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  find(sbSole.render(), "files-hidden").handlers.on_click({}, sbSole.cx); // Show Hidden ON
  sbSole.render();
  await sbSole.pumpLayout();
  await soleEnv.advanceTimers(200);
  sbSole.view.toggleFolder(".p", sbSole.cx); // open .p (499 children)
  await flushMicrotasks(12);
  sbSole.render();
  await sbSole.pumpLayout();
  await soleEnv.advanceTimers(25);
  const soleBeforeList = find(sbSole.render(), "files-list");
  const soleBeforeH = sumSizes(soleBeforeList.vlistSizes);
  assert.ok(soleBeforeH > 4000, `sole dotfolder mid-open height (${soleBeforeH})`);
  find(sbSole.render(), "files-hidden").handlers.on_click({}, sbSole.cx); // hide the ONLY listed folder!
  const soleHideFrame = sbSole.render();
  assert.equal(find(soleHideFrame, "files-empty"), null, "must NOT jump to files-empty while sole dotfolder exits (R6 F1)");
  const soleHideList = find(soleHideFrame, "files-list");
  assertValidVlist(soleHideList, "R6 F1 first frame after hiding sole dotfolder");
  assert.ok(Math.abs(sumSizes(soleHideList.vlistSizes) - soleBeforeH) < 1,
    `sole dotfolder hide preserves height (${soleBeforeH} -> ${sumSizes(soleHideList.vlistSizes)}) (R6 F1)`);
  await sbSole.pumpLayout();
  await soleEnv.advanceTimers(70);
  const soleMidList = find(sbSole.render(), "files-list");
  assert.ok(soleMidList, "virtual list remains mounted mid-exit");
  const soleMidH = sumSizes(soleMidList.vlistSizes);
  assert.ok(soleMidH > 50 && soleMidH < soleBeforeH, `sole dotfolder shrinks smoothly (${soleMidH})`);
  await soleEnv.advanceTimers(200);
  const soleDoneFrame = sbSole.render();
  assert.ok(find(soleDoneFrame, "files-empty"), "enters files-empty cleanly once sole dotfolder exit settles (R6 F1)");
  assert.equal(sbSole.view.disclosures.size, 0, "no stranded disclosure left after settlement (R6 F1)");
  assert.equal(sbSole.view.treeFrames, null, "frame driver stopped after settlement");
  assert.equal(sbSole.view.treeMotion?.timer ?? null, null, "no stranded motion timer after settlement");
  await sbSole.close();
  assert.equal(soleEnv.activeTimers().length, 0, "zero active timers remain after close");

  // R6 Finding 3 (Medium): two adjacent dotfolders opened in REVERSE order (.b then .a) sharing either a
  // leading (null) OR interior (lead.txt) anchor must NOT swap positions on Show Hidden OFF!
  for (const withLead of [false, true]) {
    const revListings = {
      "/repo": [...(withLead ? [["f", "lead.txt"]] : []), ["d", ".a"], ["d", ".b"], ["f", "vis.txt"]],
      "/repo/.a": Array.from({ length: 40 }, (_, i) => ["f", `a${i}.js`]),
      "/repo/.b": Array.from({ length: 40 }, (_, i) => ["f", `b${i}.js`]),
    };
    const revEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), revListings[args.at(-1)] ?? []);
        return ok("");
      },
    });
    const sbRev = await revEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    revEnv.store.set("echo.system", { reduceMotion: true });
    find(sbRev.render(), "files-hidden").handlers.on_click({}, sbRev.cx);
    sbRev.render();
    revEnv.store.set("echo.system", { reduceMotion: false });
    sbRev.render();
    sbRev.view.toggleFolder(".b", sbRev.cx); // open .b FIRST
    await flushMicrotasks(12);
    sbRev.render();
    await sbRev.pumpLayout();
    await revEnv.advanceTimers(20);
    sbRev.view.toggleFolder(".a", sbRev.cx); // open .a SECOND (reverse disclosure-map order!)
    await flushMicrotasks(12);
    sbRev.render();
    await sbRev.pumpLayout();
    await revEnv.advanceTimers(20);
    const revPreList = find(sbRev.render(), "files-list");
    const revPreH = sumSizes(revPreList.vlistSizes);
    const revPreKeys = assertValidVlist(revPreList, `R6 F3 pre-hide (lead=${withLead})`);
    const yOf = (list, keys, suffix) => {
      const idx = keys.findIndex(k => k.endsWith(suffix));
      assert.ok(idx >= 0, `expected key ending with ${suffix}`);
      let y = 0;
      for (let i = 0; i < idx; i++) y += list.vlistSizes[i];
      return { idx, y };
    };
    const preA = yOf(revPreList, revPreKeys, "-.a");
    const preA1 = yOf(revPreList, revPreKeys, "-.a/a1.js");
    const preB = yOf(revPreList, revPreKeys, "-.b");
    assert.ok(preA.y < preB.y, ".a sits above .b before hide");
    find(sbRev.render(), "files-hidden").handlers.on_click({}, sbRev.cx); // hide both simultaneously!
    const revPostList = find(sbRev.render(), "files-list");
    const revPostKeys = assertValidVlist(revPostList, `R6 F3 post-hide (lead=${withLead})`);
    assert.ok(Math.abs(sumSizes(revPostList.vlistSizes) - revPreH) < 1, "total height preserved");
    const postA = yOf(revPostList, revPostKeys, "-.a");
    const postA1 = yOf(revPostList, revPostKeys, "-.a/a1.js");
    const postB = yOf(revPostList, revPostKeys, "-.b");
    assert.ok(Math.abs(postA.y - preA.y) < 0.5, `.a keeps exact y (${preA.y} -> ${postA.y}) (R6 F3, lead=${withLead})`);
    assert.ok(Math.abs(postA1.y - preA1.y) < 0.5, `.a/a1.js keeps exact y (${preA1.y} -> ${postA1.y}) (R6 F3)`);
    assert.ok(Math.abs(postB.y - preB.y) < 0.5, `.b keeps exact y (${preB.y} -> ${postB.y}) (R6 F3)`);
    await sbRev.close();
  }

  // R10 Finding 1 (High) + R10 Mutation 4 + departing-file non-parent + R10 Finding 3 (Low):
  // (a) Folding a neighboring folder `a` (settled or still entering) while external sibling `z` is exiting as a
  //     detached disclosure must NOT let trailing live `after` overtake `z` (10,896 -> 89pt), and reopening `a`
  //     keeps `after` pinned. When `a` is entering, unrelated `z` must NOT be clipped into `a`'s opening (R10 Mut 4).
  // (b) Same anchor resolution works inside nested parent snapshots (`outer` closing after `outer/a` folds).
  // (c) Departing children of a replaced dotdir `.sub` must NOT attach to departing regular file `.sub` on hide.
  // (d) Unprimed RefreshRows removals expire cleanly in cache after ENTER_MS + EXIT_MS (with primed control).
  {
    const yOfExact = (list, keys, key) => {
      const idx = keys.indexOf(key);
      assert.ok(idx >= 0, `missing key ${key}`);
      let y = 0;
      for (let i = 0; i < idx; i++) y += list.vlistSizes[i];
      return { idx, y };
    };
    for (const aMode of ["settled", "entering"]) {
      let aRoot = [["d", "a"], ["d", "z"], ["f", "after"]];
      const aKids = [["f", "x0"], ["f", "x1"]];
      const zKids = Array.from({ length: 499 }, (_, i) => ["f", `c${String(i).padStart(3, "0")}.js`]);
      const aEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", aRoot);
            if (args.at(-1) === "/repo/a") return makeListing("/repo/a", aKids);
            if (args.at(-1) === "/repo/z") return makeListing("/repo/z", zKids);
          }
          return ok("");
        },
      });
      const sbA = await aEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbA.render();
      if (aMode === "settled") {
        sbA.view.toggleFolder("a", sbA.cx);
        await flushMicrotasks(12);
        sbA.render();
        await sbA.pumpLayout();
        await aEnv.advanceTimers(300);
        sbA.render();
      }
      sbA.view.toggleFolder("z", sbA.cx);
      await flushMicrotasks(12);
      sbA.render();
      await sbA.pumpLayout();
      if (aMode === "entering") {
        // Open `a` while `z` is entering -> `a` is still entering when `z` is deleted at 70ms!
        sbA.view.toggleFolder("a", sbA.cx);
        await flushMicrotasks(12);
        sbA.render();
        await sbA.pumpLayout();
      }
      await aEnv.advanceTimers(70);
      sbA.render();
      // Delete z on disk -> detached exit anchored after a/x1!
      aRoot = [["d", "a"], ["f", "after"]];
      sbA.view.refresh(sbA.cx, true);
      await flushMicrotasks(12);
      sbA.render();
      await sbA.pumpLayout();
      await aEnv.advanceTimers(10);
      const preFoldList = find(sbA.render(), "files-list");
      const preFoldKeys = assertValidVlist(preFoldList, `R10 F1(${aMode}) pre-fold`);
      const preFoldH = sumSizes(preFoldList.vlistSizes);
      const preAfter = yOfExact(preFoldList, preFoldKeys, "files-row-after");
      if (aMode === "entering") {
        // R10 Mut 4: unrelated detached z must NOT be clipped into entering a's disclosure (~10,137pt at 26pt pitch, not ~10,027pt)!
        assert.ok(preFoldH > 10125,
          `entering a must NOT clip unrelated detached sibling z (got ${preFoldH}pt) (R10 Mut 4)`);
      }
      // Fold neighboring folder `a` -> `after` MUST stay below `z`'s exit at exact y!
      sbA.view.toggleFolder("a", sbA.cx);
      const postFoldList = find(sbA.render(), "files-list");
      const postFoldKeys = assertValidVlist(postFoldList, `R10 F1(${aMode}) post-fold`);
      const postFoldH = sumSizes(postFoldList.vlistSizes);
      const postAfter = yOfExact(postFoldList, postFoldKeys, "files-row-after");
      const postZGhostIdx = postFoldKeys.findIndex(k => k.startsWith("files-ghost-") && k.endsWith("-d-z"));
      assert.ok(Math.abs(postFoldH - preFoldH) < 0.5, `R10 F1(${aMode}) total height holds`);
      assert.ok(Math.abs(postAfter.y - preAfter.y) < 0.5,
        `folding neighbor a must keep live after pinned (${preAfter.y} -> ${postAfter.y}) (R10 F1, ${aMode})`);
      assert.ok(postZGhostIdx >= 0 && postAfter.idx > postZGhostIdx,
        `live after must remain below exiting z (zGhost=${postZGhostIdx}, after=${postAfter.idx}) (R10 F1, ${aMode})`);
      // Reopen `a` 10ms later -> `after` stays pinned!
      await sbA.pumpLayout();
      await aEnv.advanceTimers(10);
      const preReopenList = find(sbA.render(), "files-list");
      const preReopenKeys = assertValidVlist(preReopenList, `R10 F1(${aMode}) pre-reopen`);
      const preReopenAfter = yOfExact(preReopenList, preReopenKeys, "files-row-after");
      sbA.view.toggleFolder("a", sbA.cx);
      const postReopenList = find(sbA.render(), "files-list");
      const postReopenKeys = assertValidVlist(postReopenList, `R10 F1(${aMode}) post-reopen`);
      const postReopenAfter = yOfExact(postReopenList, postReopenKeys, "files-row-after");
      assert.ok(Math.abs(postReopenAfter.y - preReopenAfter.y) < 0.5,
        `reopening neighbor a keeps live after pinned (${preReopenAfter.y} -> ${postReopenAfter.y}) (R10 F1, ${aMode})`);
      await sbA.close();
    }

    // Nested snapshot check: outer/{a, z, after} -> fold outer/a -> fold outer keeps outer/after below outer/z!
    {
      let outerEntries = [["d", "a"], ["d", "z"], ["f", "after"]];
      const nestAEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            const t = args.at(-1);
            if (t === "/repo") return makeListing("/repo", [["d", "outer"], ["f", "tail"]]);
            if (t === "/repo/outer") return makeListing("/repo/outer", outerEntries);
            if (t === "/repo/outer/a") return makeListing("/repo/outer/a", [["f", "x0"], ["f", "x1"]]);
            if (t === "/repo/outer/z") return makeListing("/repo/outer/z", Array.from({ length: 40 }, (_, i) => ["f", `c${i}.js`]));
          }
          return ok("");
        },
      });
      const sbNA = await nestAEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbNA.render();
      sbNA.view.toggleFolder("outer", sbNA.cx);
      await flushMicrotasks(12); sbNA.render(); await sbNA.pumpLayout(); await nestAEnv.advanceTimers(300);
      sbNA.view.toggleFolder("outer/a", sbNA.cx);
      await flushMicrotasks(12); sbNA.render(); await sbNA.pumpLayout(); await nestAEnv.advanceTimers(300);
      sbNA.view.toggleFolder("outer/z", sbNA.cx);
      await flushMicrotasks(12); sbNA.render(); await sbNA.pumpLayout(); await nestAEnv.advanceTimers(70);
      outerEntries = [["d", "a"], ["f", "after"]];
      sbNA.view.refresh(sbNA.cx, true);
      await flushMicrotasks(12); sbNA.render(); await sbNA.pumpLayout(); await nestAEnv.advanceTimers(10);
      sbNA.view.toggleFolder("outer/a", sbNA.cx);
      const preOuterFold = find(sbNA.render(), "files-list");
      const preOuterKeys = assertValidVlist(preOuterFold, "R10 F1 nested pre-outer-fold");
      const preOuterAfter = yOfExact(preOuterFold, preOuterKeys, "files-row-outer/after");
      sbNA.view.toggleFolder("outer", sbNA.cx);
      const postOuterFold = find(sbNA.render(), "files-list");
      const postOuterKeys = assertValidVlist(postOuterFold, "R10 F1 nested post-outer-fold");
      const ghostAfterIdx = postOuterKeys.findIndex(k => k.endsWith("-outer/after"));
      const ghostZIdx = postOuterKeys.findIndex(k => k.endsWith("-d-outer/z"));
      let ghostAfterY = 0;
      for (let i = 0; i < ghostAfterIdx; i++) ghostAfterY += postOuterFold.vlistSizes[i];
      assert.ok(ghostZIdx >= 0 && ghostAfterIdx > ghostZIdx && Math.abs(ghostAfterY - preOuterAfter.y) < 0.5,
        `nested outer snapshot keeps outer/after below outer/z at y=${preOuterAfter.y} (got ${ghostAfterY}) (R10 F1)`);
      await sbNA.close();
    }

    // Departing regular file `.sub` must NOT claim departing children `.sub/k*` of former dotdir `.sub` on Show Hidden OFF!
    {
      let subRoot = [["d", ".sub"], ["d", "a"], ["f", "keep.txt"]];
      const subKids = Array.from({ length: 36 }, (_, i) => ["f", `k${i}.js`]);
      const subEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", subRoot);
            if (args.at(-1) === "/repo/.sub") return makeListing("/repo/.sub", subKids);
          }
          return ok("");
        },
      });
      const sbSub = await subEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      subEnv.store.set("echo.system", { reduceMotion: true });
      find(sbSub.render(), "files-hidden").handlers.on_click({}, sbSub.cx);
      sbSub.render();
      sbSub.view.toggleFolder(".sub", sbSub.cx);
      await flushMicrotasks(12); sbSub.render();
      subEnv.store.set("echo.system", { reduceMotion: false });
      sbSub.render();
      // Replace settled dotdir .sub with regular file .sub (sorts after dir a!)
      subRoot = [["d", "a"], ["f", ".sub"], ["f", "keep.txt"]];
      sbSub.view.refresh(sbSub.cx, true);
      await flushMicrotasks(12); sbSub.render(); await sbSub.pumpLayout(); await subEnv.advanceTimers(20);
      const subPreFrame = sbSub.render();
      const subPreList = find(subPreFrame, "files-list");
      const subPreKeys = assertValidVlist(subPreList, "departing-file pre-hide");
      const preSubA = yOfExact(subPreList, subPreKeys, "files-row-a");
      find(subPreFrame, "files-hidden").handlers.on_click({}, sbSub.cx);
      const subPostList = find(sbSub.render(), "files-list");
      const subPostKeys = assertValidVlist(subPostList, "departing-file post-hide");
      const postSubA = yOfExact(subPostList, subPostKeys, "files-row-a");
      assert.ok(Math.abs(postSubA.y - preSubA.y) < 0.5,
        `hiding replacement file .sub must not teleport .sub/k* below live dir a (${preSubA.y} -> ${postSubA.y})`);
      await sbSub.close();
    }

    // R10 Finding 3 (Low) + R11 Mut E: unprimed RefreshRows removals expire at exact ENTER_MS + EXIT_MS (320ms),
    // holding 14,007pt at 319ms and expiring cleanly to 63pt at 320ms (plus primed control)!
    for (const primed of [false, true]) {
      let unpRoot = [["d", "p"], ...Array.from({ length: 498 }, (_, i) => ["f", `f${String(i).padStart(3, "0")}.js`]), ["f", "after"]];
      const unpEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", unpRoot);
            if (args.at(-1) === "/repo/p") return makeListing("/repo/p", [["f", "k.txt"]]);
          }
          return ok("");
        },
      });
      const sbUnp = await unpEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbUnp.render();
      unpRoot = [["d", "p"], ["f", "after"]];
      sbUnp.view.refresh(sbUnp.cx, true);
      await flushMicrotasks(12);
      assert.equal(sumSizes(find(sbUnp.render(), "files-list").vlistSizes), 13007);
      if (primed) {
        await sbUnp.pumpLayout();
        await unpEnv.advanceTimers(350);
      } else {
        await unpEnv.advanceTimers(319);
        assert.equal(sumSizes(find(sbUnp.render(), "files-list").vlistSizes), 13007,
          "unprimed removals stay cached at 319ms (R10 F3 / R11 Mut E)");
        await unpEnv.advanceTimers(1); // exact 320ms boundary!
      }
      const beforeOpenUnp = sumSizes(find(sbUnp.render(), "files-list").vlistSizes);
      assert.equal(beforeOpenUnp, 59, `removals settle cleanly at expiry (primed=${primed}) (R10 F3 / R11 Mut E)`);
      sbUnp.view.toggleFolder("p", sbUnp.cx);
      await flushMicrotasks(12);
      const afterOpenUnp = sumSizes(find(sbUnp.render(), "files-list").vlistSizes);
      assert.equal(afterOpenUnp, 59, `opening p after expiry holds 59pt with zero drop (primed=${primed}) (R10 F3)`);
      await sbUnp.close();
    }

    // R11 Finding 2 (Medium): two consecutive deletion batches (1 and 249 rows) and nested mixed-clock
    // deletions preserve already-painted sibling order instead of reversing batches!
    for (const batch of [1, 249]) {
      const aFiles = Array.from({ length: batch }, (_, i) => ["f", `ax${String(i).padStart(3, "0")}`]);
      const bFiles = Array.from({ length: batch }, (_, i) => ["f", `bx${String(i).padStart(3, "0")}`]);
      let bRoot = [...aFiles, ...bFiles, ["f", "tail"]];
      const bEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => (bin === "sh" && args[2] === "files" && args.at(-1) === "/repo")
          ? makeListing("/repo", bRoot)
          : ok(""),
      });
      const sbB = await bEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      sbB.render();

      // Batch 1: remove all ax*
      bRoot = [...bFiles, ["f", "tail"]];
      sbB.view.refresh(sbB.cx, true);
      await flushMicrotasks(12);
      sbB.render();
      await sbB.pumpLayout();
      await bEnv.advanceTimers(68);
      const preBList = find(sbB.render(), "files-list");
      const preBKeys = assertValidVlist(preBList, `R11 F2(batch=${batch}) pre-batch2`);
      const preA0 = yOfExact(preBList, preBKeys, "files-departing-ax000");
      assert.equal(preA0.y, 5, `R11 F2(batch=${batch}) ax000 starts at y=5`);

      // Batch 2: remove all bx* while ax* is still fading!
      bRoot = [["f", "tail"]];
      sbB.view.refresh(sbB.cx, true);
      await flushMicrotasks(12);
      const postBList = find(sbB.render(), "files-list");
      const postBKeys = assertValidVlist(postBList, `R11 F2(batch=${batch}) post-batch2`);
      const expectedTotal = 5 + (batch * 2 + 1) * 26 + 2;
      assert.equal(sumSizes(postBList.vlistSizes), expectedTotal, `R11 F2(batch=${batch}) total height holds`);
      const postA0 = yOfExact(postBList, postBKeys, "files-departing-ax000");
      const postB0 = yOfExact(postBList, postBKeys, "files-departing-bx000");
      const postTail = yOfExact(postBList, postBKeys, "files-row-tail");
      assert.equal(postA0.y, 5, `R11 F2(batch=${batch}) ax000 stays at y=5 (not displaced below bx*)`);
      assert.equal(postB0.y, 5 + batch * 26, `R11 F2(batch=${batch}) bx000 stays below ax* at y=${5 + batch * 26}`);
      assert.equal(postTail.y, 5 + batch * 2 * 26, `R11 F2(batch=${batch}) live tail stays pinned`);
      assert.deepEqual(
        postBKeys.slice(1, -1),
        [
          ...aFiles.map(([, n]) => `files-departing-${n}`),
          ...bFiles.map(([, n]) => `files-departing-${n}`),
          "files-row-tail",
        ],
        `R11 F2(batch=${batch}) full sibling order preserved`,
      );
      await sbB.close();
    }

    // Nested mixed-clock variant: remove/hide a child inside settled `d`, wait 68ms, then delete `d`.
    for (const mode of ["delete-child", "hide-dotfile"]) {
      let mxRoot = [["d", "d"], ["f", "tail"]];
      let mxD = mode === "hide-dotfile" ? [["f", ".a0"], ["f", "b0"]] : [["f", "a0"], ["f", "b0"]];
      const mxEnv = createHostEnv({
        inspectorOpen: true,
        exec: (bin, args) => {
          if (bin === "sh" && args[2] === "files") {
            if (args.at(-1) === "/repo") return makeListing("/repo", mxRoot);
            if (args.at(-1) === "/repo/d") return makeListing("/repo/d", mxD);
          }
          return ok("");
        },
      });
      const sbMx = await mxEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
      await flushMicrotasks(12);
      if (mode === "hide-dotfile") {
        find(sbMx.render(), "files-hidden").handlers.on_click({}, sbMx.cx); // Show Hidden ON
      }
      sbMx.render();
      sbMx.view.toggleFolder("d", sbMx.cx);
      await flushMicrotasks(12);
      sbMx.render();
      await sbMx.pumpLayout();
      await mxEnv.advanceTimers(300);
      sbMx.render();

      if (mode === "hide-dotfile") {
        find(sbMx.render(), "files-hidden").handlers.on_click({}, sbMx.cx); // hide .a0
      } else {
        mxD = [["f", "b0"]];
        sbMx.view.refresh(sbMx.cx, true);
        await flushMicrotasks(12);
      }
      sbMx.render();
      await sbMx.pumpLayout();
      await mxEnv.advanceTimers(68);
      const mxPreList = find(sbMx.render(), "files-list");
      const mxPreKeys = assertValidVlist(mxPreList, `R11 F2 nested(${mode}) pre-delete`);
      const child0Name = mode === "hide-dotfile" ? ".a0" : "a0";
      const mxPreChild0 = yOfExact(mxPreList, mxPreKeys, `files-departing-d/${child0Name}`);
      const mxPreB0 = yOfExact(mxPreList, mxPreKeys, "files-row-d/b0");
      const mxPreTail = yOfExact(mxPreList, mxPreKeys, "files-row-tail");

      mxRoot = [["f", "tail"]];
      mxD = [];
      sbMx.view.refresh(sbMx.cx, true);
      await flushMicrotasks(12);
      const mxList = find(sbMx.render(), "files-list");
      const mxKeys = assertValidVlist(mxList, `R11 F2 nested(${mode})`);
      assert.deepEqual(
        mxKeys.slice(1, -1),
        ["files-departing-d", `files-departing-d/${child0Name}`, "files-departing-d/b0", "files-row-tail"],
        `R11 F2 nested(${mode}) keeps d -> ${child0Name} -> b0 -> tail order`,
      );
      assert.equal(yOfExact(mxList, mxKeys, "files-departing-d").y, 5);
      assert.equal(yOfExact(mxList, mxKeys, `files-departing-d/${child0Name}`).y, mxPreChild0.y);
      assert.equal(yOfExact(mxList, mxKeys, "files-departing-d/b0").y, mxPreB0.y);
      assert.equal(yOfExact(mxList, mxKeys, "files-row-tail").y, mxPreTail.y);
      if (mode === "delete-child") {
        assert.equal(mxPreB0.y, 57);
        assert.equal(mxPreTail.y, 83);
      }
      await sbMx.close();
    }
  }

  // R7 Finding 4 (Medium): settled departing siblings (.a, .c) + active detached sibling (.b) preserve exact
  // key, y, and opacity on the hide frame (detached .b must NOT leapfrog settled .a)!
  {
    const mixHideListings = {
      "/repo": [["d", ".a"], ["d", ".b"], ["d", ".c"], ["f", "vis.txt"]],
      "/repo/.a": Array.from({ length: 10 }, (_, i) => ["f", `a${i}.js`]),
      "/repo/.b": Array.from({ length: 10 }, (_, i) => ["f", `b${i}.js`]),
      "/repo/.c": Array.from({ length: 10 }, (_, i) => ["f", `c${i}.js`]),
    };
    const mixHideEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), mixHideListings[args.at(-1)] ?? []);
        return ok("");
      },
    });
    const sbMixHide = await mixHideEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    mixHideEnv.store.set("echo.system", { reduceMotion: true });
    find(sbMixHide.render(), "files-hidden").handlers.on_click({}, sbMixHide.cx); // Show Hidden ON
    sbMixHide.render();
    sbMixHide.view.toggleFolder(".a", sbMixHide.cx);
    sbMixHide.view.toggleFolder(".c", sbMixHide.cx);
    await flushMicrotasks(12);
    sbMixHide.render();
    await sbMixHide.pumpLayout();
    await mixHideEnv.advanceTimers(250);
    mixHideEnv.store.set("echo.system", { reduceMotion: false });
    sbMixHide.render();
    sbMixHide.view.toggleFolder(".b", sbMixHide.cx); // open intervening .b
    await flushMicrotasks(12);
    sbMixHide.render();
    await sbMixHide.pumpLayout();
    await mixHideEnv.advanceTimers(25);
    const mixPreList = find(sbMixHide.render(), "files-list");
    const mixPreKeys = assertValidVlist(mixPreList, "R7 F4 pre-hide");
    const mixPreH = sumSizes(mixPreList.vlistSizes);
    const infoOf = (list, keys, suffix) => {
      const idx = keys.findIndex(k => k.endsWith(suffix));
      assert.ok(idx >= 0, `expected ${suffix}`);
      let y = 0;
      for (let i = 0; i < idx; i++) y += list.vlistSizes[i];
      const op = list.vlistRender({ start: idx, end: idx + 1 })[0].styles.opacity?.[0] ?? 1;
      return { idx, y, op };
    };
    const preA = infoOf(mixPreList, mixPreKeys, "-.a");
    const preB = infoOf(mixPreList, mixPreKeys, "-.b");
    const preB0 = infoOf(mixPreList, mixPreKeys, "-.b/b0.js");
    const preC = infoOf(mixPreList, mixPreKeys, "-.c");
    assert.ok(preA.y < preB.y && preB.y < preC.y);
    find(sbMixHide.render(), "files-hidden").handlers.on_click({}, sbMixHide.cx); // hide dotfiles!
    const mixPostList = find(sbMixHide.render(), "files-list");
    const mixPostKeys = assertValidVlist(mixPostList, "R7 F4 post-hide");
    assert.ok(Math.abs(sumSizes(mixPostList.vlistSizes) - mixPreH) < 0.5, "total height preserved");
    const postA = infoOf(mixPostList, mixPostKeys, "-.a");
    const postB = infoOf(mixPostList, mixPostKeys, "-.b");
    const postB0 = infoOf(mixPostList, mixPostKeys, "-.b/b0.js");
    const postC = infoOf(mixPostList, mixPostKeys, "-.c");
    assert.ok(Math.abs(postA.y - preA.y) < 0.5, `.a stays at y=${preA.y} instead of being leapfrogged by .b (got ${postA.y}) (R7 F4)`);
    assert.ok(Math.abs(postB.y - preB.y) < 0.5, `.b stays between .a and .c (${preB.y} -> ${postB.y}) (R7 F4)`);
    assert.ok(Math.abs(postC.y - preC.y) < 0.5, `.c stays below .b (${preC.y} -> ${postC.y}) (R7 F4)`);
    assert.ok(Math.abs(postA.op - preA.op) < 0.01 && Math.abs(postB.op - preB.op) < 0.01 && Math.abs(postB0.op - preB0.op) < 0.01,
      `opacities preserved on hide frame (.a ${preA.op}->${postA.op}, .b ${preB.op}->${postB.op}, .b/b0 ${preB0.op}->${postB0.op})`);
    await sbMixHide.close();
  }

  // R7 Mutation 1: under a settled parent, open two hidden child folders in reverse order (Parent/.b then Parent/.a),
  // hide both, then CLOSE Parent during their exits -> snapshotSubtree must preserve exact order and y!
  {
    const snapSortListings = {
      "/repo": [["d", "Parent"], ["f", "tail.txt"]],
      "/repo/Parent": [["d", ".a"], ["d", ".b"], ["f", "keep.js"]],
      "/repo/Parent/.a": Array.from({ length: 15 }, (_, i) => ["f", `a${i}.js`]),
      "/repo/Parent/.b": Array.from({ length: 15 }, (_, i) => ["f", `b${i}.js`]),
    };
    const snapSortEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), snapSortListings[args.at(-1)] ?? []);
        return ok("");
      },
    });
    const sbSnapSort = await snapSortEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    snapSortEnv.store.set("echo.system", { reduceMotion: true });
    find(sbSnapSort.render(), "files-hidden").handlers.on_click({}, sbSnapSort.cx); // Show Hidden ON
    sbSnapSort.render();
    sbSnapSort.view.toggleFolder("Parent", sbSnapSort.cx);
    await flushMicrotasks(12);
    sbSnapSort.render();
    snapSortEnv.store.set("echo.system", { reduceMotion: false });
    sbSnapSort.render();
    sbSnapSort.view.toggleFolder("Parent/.b", sbSnapSort.cx); // open .b FIRST
    await flushMicrotasks(12);
    sbSnapSort.render();
    await sbSnapSort.pumpLayout();
    await snapSortEnv.advanceTimers(20);
    sbSnapSort.view.toggleFolder("Parent/.a", sbSnapSort.cx); // open .a SECOND
    await flushMicrotasks(12);
    sbSnapSort.render();
    await sbSnapSort.pumpLayout();
    await snapSortEnv.advanceTimers(20);
    find(sbSnapSort.render(), "files-hidden").handlers.on_click({}, sbSnapSort.cx); // hide both!
    sbSnapSort.render();
    await sbSnapSort.pumpLayout();
    await snapSortEnv.advanceTimers(15);
    const snapPreList = find(sbSnapSort.render(), "files-list");
    const snapPreKeys = assertValidVlist(snapPreList, "R7 Mut 1 pre-parent-close");
    const yKey = (list, keys, suffix) => {
      const idx = keys.findIndex(k => k.endsWith(suffix));
      assert.ok(idx >= 0, `expected ${suffix}`);
      let y = 0;
      for (let i = 0; i < idx; i++) y += list.vlistSizes[i];
      return { idx, y };
    };
    const preChildA = yKey(snapPreList, snapPreKeys, "-Parent/.a");
    const preChildB = yKey(snapPreList, snapPreKeys, "-Parent/.b");
    assert.ok(preChildA.y < preChildB.y);
    // Close Parent during their exits -> exercises snapshotSubtree same-anchor sort (R7 Mut 1)!
    sbSnapSort.view.toggleFolder("Parent", sbSnapSort.cx);
    const snapPostList = find(sbSnapSort.render(), "files-list");
    const snapPostKeys = assertValidVlist(snapPostList, "R7 Mut 1 post-parent-close");
    const postChildA = yKey(snapPostList, snapPostKeys, "-Parent/.a");
    const postChildB = yKey(snapPostList, snapPostKeys, "-Parent/.b");
    assert.ok(Math.abs(postChildA.y - preChildA.y) < 0.5,
      `Parent/.a keeps exact y across parent close (${preChildA.y} -> ${postChildA.y}) (R7 Mut 1)`);
    assert.ok(Math.abs(postChildB.y - preChildB.y) < 0.5,
      `Parent/.b keeps exact y across parent close (${preChildB.y} -> ${postChildB.y}) (R7 Mut 1)`);
    assert.ok(postChildA.idx < postChildB.idx, "Parent/.a stays before Parent/.b in parent snapshot (R7 Mut 1)");
    await sbSnapSort.close();
  }

  // R7 Finding 6 (Medium) + R7 Mutation 2:
  // (a) Equal-gap boundary: live rows [p, p/n, zz-after] with departing root mid and departing child p/.foo sharing gap 2
  //     must order p/.foo BEFORE mid, and folding p must leave mid and zz-after untouched at exact y!
  // (b) Foreign departure in the middle of a live subtree (b/.b1 departing while a opens) stays under b, NOT swallowed into a!
  {
    let r7f6Root = [["d", "p"], ["f", "mid"], ["f", "zz-after"]];
    let r7f6P = [["d", "n"], ["f", ".foo"]];
    const r7f6Env = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") {
          if (args.at(-1) === "/repo") return makeListing("/repo", r7f6Root);
          if (args.at(-1) === "/repo/p") return makeListing("/repo/p", r7f6P);
        }
        return ok("");
      },
    });
    const sbR7F6 = await r7f6Env.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    r7f6Env.store.set("echo.system", { reduceMotion: true });
    find(sbR7F6.render(), "files-hidden").handlers.on_click({}, sbR7F6.cx); // Show Hidden ON
    sbR7F6.render();
    sbR7F6.view.toggleFolder("p", sbR7F6.cx);
    await flushMicrotasks(12);
    sbR7F6.render();
    await sbR7F6.pumpLayout();
    await r7f6Env.advanceTimers(250);
    r7f6Env.store.set("echo.system", { reduceMotion: false });
    sbR7F6.render();
    // Delete root mid (position 3 -> gap 2), then hide p/.foo (also gap 2) -> raw reconciled puts mid before p/.foo!
    r7f6Root = [["d", "p"], ["f", "zz-after"]];
    sbR7F6.view.refresh(sbR7F6.cx, true);
    await flushMicrotasks(12);
    sbR7F6.render();
    await sbR7F6.pumpLayout();
    find(sbR7F6.render(), "files-hidden").handlers.on_click({}, sbR7F6.cx); // p/.foo departs at same gap 2!
    const eqList = find(sbR7F6.render(), "files-list");
    const eqKeys = assertValidVlist(eqList, "R7 F6 equal-gap departures");
    const fooIdx = eqKeys.indexOf("files-departing-p/.foo");
    const midIdx = eqKeys.indexOf("files-departing-mid");
    const afterIdx = eqKeys.indexOf("files-row-zz-after");
    assert.ok(fooIdx >= 0 && midIdx >= 0 && afterIdx >= 0);
    assert.ok(fooIdx < midIdx && midIdx < afterIdx,
      `p/.foo (${fooIdx}) must precede root mid (${midIdx}) before zz-after (${afterIdx}) (R7 F6)`);
    let midYBefore = 0, afterYBefore = 0;
    for (let i = 0; i < midIdx; i++) midYBefore += eqList.vlistSizes[i];
    for (let i = 0; i < afterIdx; i++) afterYBefore += eqList.vlistSizes[i];
    // Fold p -> unrelated mid and zz-after keep exact y coordinates!
    sbR7F6.view.toggleFolder("p", sbR7F6.cx);
    const foldEqList = find(sbR7F6.render(), "files-list");
    const foldEqKeys = assertValidVlist(foldEqList, "R7 F6 after folding p");
    const midIdxAfter = foldEqKeys.indexOf("files-departing-mid");
    const afterIdxAfter = foldEqKeys.indexOf("files-row-zz-after");
    let midYAfter = 0, afterYAfter = 0;
    for (let i = 0; i < midIdxAfter; i++) midYAfter += foldEqList.vlistSizes[i];
    for (let i = 0; i < afterIdxAfter; i++) afterYAfter += foldEqList.vlistSizes[i];
    assert.ok(Math.abs(midYAfter - midYBefore) < 0.5, `folding p leaves root mid at y=${midYBefore} (got ${midYAfter}) (R7 F6)`);
    assert.ok(Math.abs(afterYAfter - afterYBefore) < 0.5, `folding p leaves zz-after at y=${afterYBefore} (got ${afterYAfter}) (R7 F6)`);
    await sbR7F6.close();

    // (b) R7 Mutation 2: foreign departure (b/.b1) in the middle of live subtree a/ must NOT be swallowed by a!
    const normListings = {
      "/repo": [["d", "a"], ["d", "b"], ["f", "tail.txt"]],
      "/repo/a": [["f", "a1.js"], ["f", "a2.js"], ["f", "a3.js"], ["f", "a4.js"]],
      "/repo/b": [["f", ".b1"], ["f", ".b2"], ["f", ".b3"]],
    };
    const normEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), normListings[args.at(-1)] ?? []);
        return ok("");
      },
    });
    const sbNorm = await normEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    normEnv.store.set("echo.system", { reduceMotion: true });
    find(sbNorm.render(), "files-hidden").handlers.on_click({}, sbNorm.cx); // Show Hidden ON
    sbNorm.render();
    sbNorm.view.toggleFolder("b", sbNorm.cx);
    await flushMicrotasks(12);
    sbNorm.render();
    normEnv.store.set("echo.system", { reduceMotion: false });
    sbNorm.render();
    // Hide dotfiles -> b/.b1..b3 depart at flat indices 2,3,4; immediately open a (4 children) so raw RefreshRows
    // would splice b/.b1..b3 inside a's subtree!
    find(sbNorm.render(), "files-hidden").handlers.on_click({}, sbNorm.cx);
    sbNorm.render();
    await sbNorm.pumpLayout();
    await normEnv.advanceTimers(20);
    const normBeforeOpenH = sumSizes(find(sbNorm.render(), "files-list").vlistSizes);
    sbNorm.view.toggleFolder("a", sbNorm.cx);
    await flushMicrotasks(12);
    const normAfterOpenList = find(sbNorm.render(), "files-list");
    const normAfterOpenKeys = assertValidVlist(normAfterOpenList, "R7 Mut 2 open a while b/.b* depart");
    assert.ok(Math.abs(sumSizes(normAfterOpenList.vlistSizes) - normBeforeOpenH) < 0.5,
      `opening a must NOT swallow departing b/.b1..b3 (${normBeforeOpenH} -> ${sumSizes(normAfterOpenList.vlistSizes)}) (R7 Mut 2)`);
    const bIdxNorm = normAfterOpenKeys.indexOf("files-row-b");
    const b1IdxNorm = normAfterOpenKeys.indexOf("files-departing-b/.b1");
    assert.ok(bIdxNorm >= 0 && b1IdxNorm === bIdxNorm + 1,
      `b/.b1 (${b1IdxNorm}) stays immediately under b (${bIdxNorm}), never inside a (R7 Mut 2)`);
    await sbNorm.close();
  }

  // R6 Finding 4 (Medium): re-showing a detached folder late (135ms into 140ms exit, < 1 row pitch remaining)
  // in BOTH logical folder states (open AND closed) preserves parent clipped height, parent opacity, and sibling z's top,
  // then settles to a full 28pt parent row at opacity 1!
  for (const hideDuringClose of [false, true]) {
    const lateListings = {
      "/repo": [["d", ".p"], ["f", "z"]],
      "/repo/.p": [["f", "c1.js"], ["f", "c2.js"]],
    };
    const lateEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), lateListings[args.at(-1)] ?? []);
        return ok("");
      },
    });
    const sbLate = await lateEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
    await flushMicrotasks(12);
    lateEnv.store.set("echo.system", { reduceMotion: true });
    find(sbLate.render(), "files-hidden").handlers.on_click({}, sbLate.cx); // Show Hidden ON
    sbLate.render();
    if (hideDuringClose) {
      sbLate.view.toggleFolder(".p", sbLate.cx);
      await flushMicrotasks(12);
      sbLate.render();
    }
    lateEnv.store.set("echo.system", { reduceMotion: false });
    sbLate.render();
    sbLate.view.toggleFolder(".p", sbLate.cx); // start opening (or closing) .p
    await flushMicrotasks(12);
    sbLate.render();
    await sbLate.pumpLayout();
    await lateEnv.advanceTimers(25);
    find(sbLate.render(), "files-hidden").handlers.on_click({}, sbLate.cx); // detach .p
    sbLate.render();
    await sbLate.pumpLayout();
    await lateEnv.advanceTimers(135); // 135ms into 140ms exit: < 1 row pitch remaining!
    const latePreList = find(sbLate.render(), "files-list");
    const latePreKeys = assertValidVlist(latePreList, `R6 F4 pre-reshow (close=${hideDuringClose})`);
    const latePreH = sumSizes(latePreList.vlistSizes);
    const pPreIdx = latePreKeys.findIndex(k => k.endsWith("-.p"));
    const zPreIdx = latePreKeys.indexOf("files-row-z");
    assert.ok(pPreIdx >= 0 && zPreIdx > pPreIdx);
    const pPreH = latePreList.vlistSizes[pPreIdx];
    assert.ok(pPreH > 0 && pPreH < 20, `parent .p clipped below one row pitch (${pPreH}) before late re-show`);
    const pPreOp = latePreList.vlistRender({ start: pPreIdx, end: pPreIdx + 1 })[0].styles.opacity?.[0] ?? 1;
    assert.ok(pPreOp > 0.01 && pPreOp < 0.3, `parent .p opacity faded (${pPreOp}) before late re-show`);
    let zPreTop = 0;
    for (let i = 0; i < zPreIdx; i++) zPreTop += latePreList.vlistSizes[i];

    find(sbLate.render(), "files-hidden").handlers.on_click({}, sbLate.cx); // late re-show!
    const latePostList = find(sbLate.render(), "files-list");
    const latePostKeys = assertValidVlist(latePostList, `R6 F4 post-reshow (close=${hideDuringClose})`);
    const latePostH = sumSizes(latePostList.vlistSizes);
    assert.ok(Math.abs(latePostH - latePreH) < 0.5,
      `late re-show (close=${hideDuringClose}) preserves total height (${latePreH} -> ${latePostH}) (R6 F4)`);
    const pPostIdx = latePostKeys.indexOf("files-row-.p");
    const zPostIdx = latePostKeys.indexOf("files-row-z");
    assert.equal(pPostIdx, pPreIdx, "returning .p stays in place");
    let zPostTop = 0;
    for (let i = 0; i < zPostIdx; i++) zPostTop += latePostList.vlistSizes[i];
    assert.ok(Math.abs(zPostTop - zPreTop) < 0.5,
      `sibling z top stays unchanged on late re-show (${zPreTop} -> ${zPostTop}) (R6 F4)`);
    const pPostOp = latePostList.vlistRender({ start: pPostIdx, end: pPostIdx + 1 })[0].styles.opacity?.[0] ?? 1;
    assert.ok(Math.abs(pPostOp - pPreOp) < 0.005,
      `parent .p keeps painted opacity (${pPreOp} -> ${pPostOp}) instead of flashing to 1 (R6 F4)`);

    // Settle completely -> .p reaches full 28pt height at opacity 1 with zero lingering disclosures!
    await sbLate.pumpLayout();
    await lateEnv.advanceTimers(250);
    const lateFinalList = find(sbLate.render(), "files-list");
    const lateFinalKeys = assertValidVlist(lateFinalList, `R6 F4 settled (close=${hideDuringClose})`);
    const pFinalIdx = lateFinalKeys.indexOf("files-row-.p");
    assert.equal(lateFinalList.vlistSizes[pFinalIdx], 26, "settled .p reaches full 26pt row height");
    assert.equal(lateFinalList.vlistRender({ start: pFinalIdx, end: pFinalIdx + 1 })[0].styles.opacity?.[0] ?? 1, 1,
      "settled .p reaches full opacity 1");
    assert.equal(sbLate.view.disclosures.size, 0, "reattached disclosure clears cleanly after settlement");
    await sbLate.close();
  }
  // Reopen DirA cleanly, pump Show Hidden mid-add -> DirMid/ordinary.js stays strictly between DirA/.a-* and DirZ/.z-*!
  sbM.view.toggleFolder("DirA", sbM.cx);
  sbM.render();
  await sbM.pumpLayout();
  sbM.render();
  await sbM.pumpLayout();
  await multiEnv.advanceTimers(25);
  const mMidList = find(sbM.render(), "files-list");
  const mMidKeys = assertValidVlist(mMidList, "two bulk dotfile runs separated by DirMid");
  multiBuilds = 0;
  mMidList.vlistRender(viewportRangeFor(mMidList.vlistSizes, 160, 0));
  assert.ok(multiBuilds <= 10, `multi-run mid-add 160pt viewport builds <=10 rows, got ${multiBuilds}`);
  const midOrdIdx = mMidKeys.indexOf("files-row-DirMid/ordinary.js");
  const lastDirAIdx = mMidKeys.findLastIndex(k => k.startsWith("files-row-DirA/.a-"));
  const firstDirZIdx = mMidKeys.findIndex(k => k.startsWith("files-row-DirZ/.z-"));
  assert.ok(lastDirAIdx > 0 && midOrdIdx > lastDirAIdx && firstDirZIdx > midOrdIdx,
    `DirMid/ordinary.js (${midOrdIdx}) stays strictly between DirA/.a-* (${lastDirAIdx}) and DirZ/.z-* (${firstDirZIdx})`);
  await sbM.close();

  // R3 Finding 2 (High): hiding 499 dotfiles inside a STILL-OPENING parent folder must stay <=10 row builders
  // even 1 ms before hide completes (while parent disclosure is still active)!
  const openDirListings = {
    "/repo": [["d", "OpenDir"], ["f", "after.txt"]],
    "/repo/OpenDir": [
      ...Array.from({ length: 499 }, (_, i) => ["f", `.h-${String(i).padStart(3, "0")}`]),
      ["f", "ordinary.js"],
    ],
  };
  const openEnv = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), openDirListings[args.at(-1)] ?? []);
      return ok("");
    },
  });
  const sbOpen = await openEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  sbOpen.view.showHidden = true;
  sbOpen.render();
  let openBuilds = 0;
  const origOpenRow = sbOpen.view.row;
  sbOpen.view.row = function (...args) {
    openBuilds++;
    return origOpenRow.apply(this, args);
  };
  // Open OpenDir (180ms entrance), pump prime, advance 9ms into entrance, then toggle Show Hidden OFF via header button!
  sbOpen.view.toggleFolder("OpenDir", sbOpen.cx);
  await flushMicrotasks(12);
  sbOpen.render();
  await sbOpen.pumpLayout();
  await openEnv.advanceTimers(9);
  const fOpening = sbOpen.render();
  assert.equal(sbOpen.view.disclosures.get("OpenDir")?.opening, true, "OpenDir disclosure is active");
  find(fOpening, "files-hidden").handlers.on_click({}, sbOpen.cx);
  sbOpen.render();
  await sbOpen.pumpLayout(); // RefreshRows driver starts 140ms hide
  await openEnv.advanceTimers(139); // 1ms before hide completes while OpenDir entrance (180ms) is STILL active!
  assert.equal(sbOpen.view.disclosures.get("OpenDir")?.opening, true, "OpenDir entrance still active 1ms before hide expires");
  const nearExpiryList = find(sbOpen.render(), "files-list");
  const nearExpiryKeys = assertValidVlist(nearExpiryList, "R3 F2: hide 499 dotfiles inside opening folder 1ms before expiry");
  openBuilds = 0;
  nearExpiryList.vlistRender(viewportRangeFor(nearExpiryList.vlistSizes, 160, 0));
  assert.ok(openBuilds <= 10, `hiding 499 dotfiles inside opening folder must build <=10 rows, got ${openBuilds}`);
  const ordOpenIdx = nearExpiryKeys.indexOf("files-row-OpenDir/ordinary.js");
  const afterTxtIdx = nearExpiryKeys.indexOf("files-row-after.txt");
  assert.ok(ordOpenIdx > 0 && afterTxtIdx > ordOpenIdx,
    `unaffected OpenDir/ordinary.js (${ordOpenIdx}) stays ordered before after.txt (${afterTxtIdx})`);
  await sbOpen.close();

  // R3 Finding 3 (High): ordinary bulk deletion (500 -> 1 file) must NOT build 67 or 261 invisible row bodies during collapse!
  let bulkDelEntries = [
    ...Array.from({ length: 250 }, (_, i) => ["f", `a-${String(i).padStart(3, "0")}.js`]),
    ["f", "live.js"],
    ...Array.from({ length: 249 }, (_, i) => ["f", `z-${String(i).padStart(3, "0")}.js`]),
  ];
  const delEnv = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files" && args.at(-1) === "/repo") return makeListing("/repo", bulkDelEntries);
      return ok("");
    },
  });
  const sbDel = await delEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  sbDel.render();
  let delBuilds = 0;
  const origDelRow = sbDel.view.row;
  sbDel.view.row = function (...args) {
    delBuilds++;
    return origDelRow.apply(this, args);
  };
  // Delete 499 of 500 files, keeping live.js in the middle!
  bulkDelEntries = [["f", "live.js"]];
  sbDel.view.refresh(sbDel.cx, true);
  await flushMicrotasks(12);
  sbDel.render();
  await sbDel.pumpLayout(); // RefreshRows driver starts 120ms fade
  await delEnv.advanceTimers(120); // fade finishes -> fx.collapse = true (140ms collapse starts)
  sbDel.render();
  await sbDel.pumpLayout(); // heightStart begins 16ms frame timer

  // R4 Mutation 5: verify grouped multi-row collapse budget equals exact sum of individual expected extents at t=64ms!
  await delEnv.advanceTimers(64);
  const del64List = find(sbDel.render(), "files-list");
  const del64Keys = assertValidVlist(del64List, "R4 Mut 5: bulk collapse exact budget at 64ms");
  const colA64Idx = del64Keys.indexOf("files-collapse-a-000.js");
  assert.ok(colA64Idx > 0);
  const expectedA64 = 250 * 26 * (1 - (64 / 140) ** 3);
  assert.ok(Math.abs(del64List.vlistSizes[colA64Idx] - expectedA64) < 1,
    `250-row collapse spacer height (${del64List.vlistSizes[colA64Idx]}) must equal exact sum (${expectedA64})`);

  // Check 4 ms before expiry (136ms into collapse) AND 1 ms before expiry (139ms into collapse)!
  await delEnv.advanceTimers(72); // total 136ms into collapse
  const del4msList = find(sbDel.render(), "files-list");
  const del4msKeys = assertValidVlist(del4msList, "R3 F3: bulk collapse 4ms before expiry");
  delBuilds = 0;
  del4msList.vlistRender(viewportRangeFor(del4msList.vlistSizes, 160, 0));
  assert.ok(delBuilds <= 2, `bulk collapse 4ms before expiry must build <=2 rows (0 invisible), got ${delBuilds}`);
  const live4Idx = del4msKeys.indexOf("files-row-live.js");
  const colAIdx = del4msKeys.indexOf("files-collapse-a-000.js");
  const colZIdx = del4msKeys.indexOf("files-collapse-z-000.js");
  assert.ok(colAIdx > 0 && live4Idx > colAIdx && colZIdx > live4Idx,
    `live.js (${live4Idx}) stays between coalesced collapse spacers (${colAIdx}, ${colZIdx})`);
  const del4msH = sumSizes(del4msList.vlistSizes);

  await delEnv.advanceTimers(3); // 139ms into collapse (1ms before expiry)
  const del1msList = find(sbDel.render(), "files-list");
  assertValidVlist(del1msList, "R3 F3: bulk collapse 1ms before expiry");
  delBuilds = 0;
  del1msList.vlistRender(viewportRangeFor(del1msList.vlistSizes, 160, 0));
  assert.ok(delBuilds <= 2, `bulk collapse 1ms before expiry must build <=2 rows (0 invisible), got ${delBuilds}`);
  const del1msH = sumSizes(del1msList.vlistSizes);
  assert.ok(del1msH < del4msH && del1msH > 40, `bulk collapse continues shrinking smoothly over full duration (${del4msH} -> ${del1msH})`);

  await delEnv.advanceTimers(20);
  const delSettledKeys = assertValidVlist(find(sbDel.render(), "files-list"), "bulk collapse settled");
  assert.deepEqual(delSettledKeys, ["files-spacer-top", "files-row-live.js", "files-spacer-bottom"]);
  assert.equal(sbDel.view.treeFrames, null);
  await sbDel.close();
});

test("Files RefreshRows resize/collapse intervals, mixed Reduce Motion, session teardown, default+hover scroll edge sync, 1x metric reads, and chooser preservation", async () => {
  let rootEntries = [["f", "gone.js"], ["f", "keep.js"], ["f", ".secret"]];
  const env = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files" && args.at(-1) === "/repo") return makeListing("/repo", rootEntries);
      return ok("");
    },
  });
  const sb = await env.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: true });
  await flushMicrotasks(12);
  sb.render();

  // Mutation #9: showHidden add animates intermediate height (> 0.001 and < 28) on BOTH sizes[] and painted wrapper.
  sb.view.toggleHidden(sb.cx);
  const addSeed = sb.render();
  assertValidVlist(find(addSeed, "files-list"), "showHidden add seed");
  assert.equal(find(addSeed, "files-list").vlistSizes[1], 0.001, ".secret add seed starts collapsed");
  await sb.pumpLayout();
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(60);
  const addMidFrame = sb.render();
  const addMidList = find(addMidFrame, "files-list");
  const addMidH = addMidList.vlistSizes[1];
  assert.ok(addMidH > 1 && addMidH < 27.5, `expected intermediate showHidden add height, got ${addMidH}`);
  assert.equal(find(addMidList, "file-refresh-.secret").styles.h[0], addMidH, "painted wrapper matches slot size");
  assertZeroEventHandlers(addMidList.childrenList, "showHidden mid-add");

  // Reversal during showHidden add -> hide continues from current intermediate height!
  sb.view.toggleHidden(sb.cx);
  const revRemoveFrame = sb.render();
  const revRemoveH = find(revRemoveFrame, "files-list").vlistSizes[1];
  assert.ok(Math.abs(revRemoveH - addMidH) < 0.5, `showHidden reversal continues from ${addMidH}, got ${revRemoveH}`);
  await sb.pumpLayout();
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(60);
  const midHideH = find(sb.render(), "files-list").vlistSizes[1];
  assert.ok(midHideH > 0.001 && midHideH < revRemoveH, `hide shrinks from ${revRemoveH}, got ${midHideH}`);

  // R1 Finding 9: enabling Reduce Motion mid-removal settles lone hidden row immediately and stops frame timer.
  env.store.set("echo.system", { reduceMotion: true });
  const reducedMidFrame = sb.render();
  const reducedMidList = find(reducedMidFrame, "files-list");
  assert.equal(reducedMidList.vlistCount, 4, "Reduce Motion removes outgoing .secret immediately (top + gone + keep + bottom)");
  assert.equal(find(reducedMidList, "files-departing-.secret"), null);
  await env.advanceTimers(20);
  assert.equal(sb.view.treeFrames, null);
  env.store.set("echo.system", { reduceMotion: false });
  sb.render();

  // Surviving Mutation #1: ordinary fade->collapse animates intermediate slot height (< 28) AND treeFrames drives notifications!
  rootEntries = [["f", "keep.js"], ["f", ".secret"]]; // remove gone.js
  sb.view.refresh(sb.cx, true);
  await flushMicrotasks(12);
  sb.render();
  await sb.pumpLayout(); // RefreshRows driver starts 120ms fade
  await env.advanceTimers(125); // fade ends -> fx.collapse = true
  sb.render();
  await sb.pumpLayout(); // heightStart mounts 16ms treeFrames interval
  assert.ok(sb.view.treeFrames, "ordinary collapse starts treeFrames interval");
  const notifiesBeforeCollapseTick = sb.cx.notifies;
  await env.advanceTimers(64); // DO NOT call sb.render() first: interval must drive notifies!
  assert.ok(sb.cx.notifies > notifiesBeforeCollapseTick,
    "treeFrames interval drives repaint notifications during ordinary collapse");
  const collapseMidList = find(sb.render(), "files-list");
  const goneIdx = Array.from({ length: collapseMidList.vlistCount }, (_, i) => collapseMidList.vlistKeyFn(i))
    .indexOf("files-departing-gone.js");
  assert.ok(goneIdx >= 1, "collapsing gone.js is present during collapse");
  const collapseMidH = collapseMidList.vlistSizes[goneIdx];
  assert.ok(collapseMidH > 0.001 && collapseMidH < 27.5,
    `ordinary collapse slot height must be strictly intermediate (< 28), got ${collapseMidH}`);
  await env.advanceTimers(200);
  const postCollapseKeys = assertValidVlist(find(sb.render(), "files-list"), "post ordinary collapse");
  assert.ok(!postCollapseKeys.includes("files-departing-gone.js"), "gone.js removed after collapse finishes");
  assert.equal(sb.view.treeFrames, null, "treeFrames stops once collapse finishes");

  // R2 Finding 6: overlapping ordinary deletion (drop.js) + showHidden hide (.secret) + Reduce Motion + refresh (fresh.js)
  // must settle .secret immediately WITHOUT vanishing and reinserting drop.js!
  rootEntries = [["f", "drop.js"], ["f", "keep.js"], ["f", ".secret"]];
  sb.view.showHidden = true;
  sb.view.refresh(sb.cx, true);
  await flushMicrotasks(12);
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(250);
  sb.render();

  // Remove drop.js (starts 120ms ordinary fade), then hide .secret (starts resizing removal).
  rootEntries = [["f", "keep.js"], ["f", ".secret"]];
  sb.view.refresh(sb.cx, true);
  await flushMicrotasks(12);
  sb.render();
  await sb.pumpLayout();
  sb.view.toggleHidden(sb.cx);
  sb.render();
  await sb.pumpLayout();
  await env.advanceTimers(30); // still inside drop.js's 120ms fade!

  // Enable Reduce Motion -> .secret must settle out immediately while drop.js remains cleanly in place!
  env.store.set("echo.system", { reduceMotion: true });
  const mixedReducedKeys = assertValidVlist(find(sb.render(), "files-list"), "mixed effects under Reduce Motion");
  assert.ok(!mixedReducedKeys.includes("files-departing-.secret"), ".secret resizing removal settles immediately under Reduce Motion");
  assert.ok(mixedReducedKeys.includes("files-departing-drop.js"), "unrelated fading drop.js stays in place (no vanish/reinsert)");

  // Refresh adds fresh.js BEFORE drop.js's fade deadline -> drop.js stays continuous without jumping back in!
  rootEntries = [["f", "fresh.js"], ["f", "keep.js"], ["f", ".secret"]];
  sb.view.refresh(sb.cx, true);
  await flushMicrotasks(12);
  const afterFreshKeys = assertValidVlist(find(sb.render(), "files-list"), "refresh during mixed Reduce Motion");
  assert.ok(afterFreshKeys.includes("files-departing-drop.js"), "drop.js remained present cleanly until fade deadline");
  assert.ok(afterFreshKeys.includes("files-row-fresh.js"));
  await env.advanceTimers(200);
  env.store.set("echo.system", { reduceMotion: false });
  sb.render();

  // R1 Finding 8 + Mutation #10: RefreshRows driver & timers must be cancelled on stopTreeRefresh() AND close().
  sb.view.toggleHidden(sb.cx);
  const pendingAddFrame = sb.render();
  const capturedDriver = find(pendingAddFrame, `files-refresh-${sb.view.treeMotion.token}`);
  assert.ok(capturedDriver, "RefreshRows driver prime exists before stopTreeRefresh");
  sb.view.stopTreeRefresh();
  const notifiesAfterStop = sb.cx.notifies;
  const timersBeforeStaleDriver = env.activeTimers().length;
  capturedDriver.handlers.on_size_change({}, sb.cx);
  await env.advanceTimers(0);
  assert.equal(sb.cx.notifies, notifiesAfterStop, "stale driver prime after stopTreeRefresh must not notify");
  assert.equal(env.activeTimers().length, timersBeforeStaleDriver, "stale driver prime must schedule zero timers");
  await sb.close();

  // R2 Finding 8 + Finding 11 + Surviving Mutation #2: hover-mode 1x metric reads, edge-crossing notify WITHOUT explicit render,
  // 0 parent notifies on same-edge motion, AND default-mode native scrollbar drag edge sync!
  let dragEntries = Array.from({ length: 40 }, (_, i) => ["f", `file-${String(i).padStart(2, "0")}.js`]);
  const dragEnv = createHostEnv({
    inspectorOpen: true,
    exec: (bin, args) => {
      if (bin === "sh" && args[2] === "files" && args.at(-1) === "/repo") return makeListing("/repo", dragEntries);
      return ok("");
    },
  });
  const sb2 = await dragEnv.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: true });
  await flushMicrotasks(12);
  // Wire isolated child entity support on sb2.cx so we verify parent vs thumbEntity notifications separately!
  let parentNotifies = 0, thumbNotifies = 0;
  const createdThumbs = [];
  sb2.cx.new = (ViewClass, props) => {
    const inst = new ViewClass();
    inst.init?.(props);
    const entity = { view: inst, released: false, release() { this.released = true; } };
    createdThumbs.push(entity);
    return entity;
  };
  const origNotify = sb2.cx.notify.bind(sb2.cx);
  sb2.cx.notify = (entity) => {
    if (entity) { thumbNotifies++; return; }
    parentNotifies++;
    origNotify();
  };
  // R3 Finding 4 (Medium): equal owner/list viewport heights (160/160), native end = 967 (1127 - 160)!
  // Both hover AND default modes must turn bottom fade OFF at 967, and hover thumb must stop at y=150 (160 - 10)!
  let handleY = 0;
  let offsetReads = 0, contentReads = 0, viewportReads = 0;
  sb2.view.treeScroll.offset = () => { offsetReads++; return { x: 0, y: handleY }; };
  sb2.view.treeScroll.content_size = () => { contentReads++; return { width: 260, height: 1127 }; };
  sb2.view.treeScroll.viewport_size = () => { viewportReads++; return { width: 260, height: 160 }; };
  const dragFrame = sb2.render();
  const vp = find(dragFrame, "files-list-viewport");
  vp.handlers.on_size_change({ width: 260, height: 160 }, sb2.cx);
  vp.handlers.on_hover(true, sb2.cx);
  const hoverFrame = sb2.render();
  assert.equal(find(hoverFrame, "scroll-edge-top"), null);
  assert.ok(find(hoverFrame, "scroll-edge-bottom"));

  // Start native thumb drag -> render once to mount thumbEntity so steady movement notifies thumb only.
  find(hoverFrame, "files-list-native-scrollbar").handlers["on_mouse_down:left"]({}, sb2.cx);
  assert.equal(createdThumbs.length, 1, "hover scrollbar creates isolated PillScrollbarThumbView entity");
  sb2.render();

  // 1) Cross top edge (0 -> 200): 1 metric read per getter AND parent notified BEFORE any explicit sb2.render()!
  offsetReads = contentReads = viewportReads = 0;
  const parentBeforeTopCross = parentNotifies;
  const thumbBeforeTopCross = thumbNotifies;
  handleY = 200;
  await dragEnv.advanceTimers(16);
  assert.equal(offsetReads, 1, "moving tick reads handle.offset() exactly once (Finding 11)");
  assert.equal(contentReads, 1, "moving tick reads handle.content_size() exactly once");
  assert.equal(viewportReads, 1, "moving tick reads handle.viewport_size() exactly once");
  assert.equal(sb2.view.treeEdges.top, true, "treeEdges.top flips BEFORE explicit render");
  assert.equal(sb2.view.treeEdges.bottom, true);
  assert.equal(parentNotifies, parentBeforeTopCross + 1,
    "edge crossing during hover drag notifies parent BEFORE explicit render (Surviving Mutation #2)");
  assert.equal(thumbNotifies, thumbBeforeTopCross + 1, "thumb entity also notified for offset movement");

  // 2) Move within same edge state (200 -> 300, both top & bottom true): 1 metric read each and ZERO parent notifies!
  offsetReads = contentReads = viewportReads = 0;
  const parentBeforeMidMove = parentNotifies;
  const thumbBeforeMidMove = thumbNotifies;
  handleY = 300;
  await dragEnv.advanceTimers(16);
  assert.equal(offsetReads, 1, "same-edge moving tick reads handle.offset() once");
  assert.equal(contentReads, 1);
  assert.equal(viewportReads, 1);
  assert.equal(parentNotifies, parentBeforeMidMove,
    "movement within the same edge state must NOT notify parent (thumb entity only)");
  assert.equal(thumbNotifies, thumbBeforeMidMove + 1, "thumb entity updates on same-edge movement");

  // 3) Cross bottom edge at documented native end (300 -> 967 = 1127 - 160): parent notified BEFORE explicit render,
  // bottom fade turns OFF at 967, and hover thumb stops at y=150 (10pt clear of 160pt rounded rim)!
  const parentBeforeBotCross = parentNotifies;
  handleY = 967;
  await dragEnv.advanceTimers(16);
  assert.equal(sb2.view.treeEdges.bottom, false, "treeEdges.bottom flips OFF at native end 967 BEFORE explicit render");
  assert.equal(parentNotifies, parentBeforeBotCross + 1,
    "bottom edge crossing at 967 notifies parent BEFORE explicit render");
  const bottomDragFrame = sb2.render();
  assert.ok(find(bottomDragFrame, "scroll-edge-top"), "native thumb drag to native end 967 reveals top fade");
  assert.equal(find(bottomDragFrame, "scroll-edge-bottom"), null, "native thumb drag to native end 967 hides bottom fade");
  const thumbNodeAtEnd = find(createdThumbs[0].view.render(), "files-list-scroll-thumb");
  assert.ok(thumbNodeAtEnd, "isolated thumb entity renders scroll thumb at bottom limit");
  assert.equal(thumbNodeAtEnd.styles.top[0] + thumbNodeAtEnd.styles.h[0], 150,
    "hover thumb stops at y=150 (160 - 10pt corner inset), never overlapping bottom inset (R3 Finding 4)");
  assert.equal(sb2.view._scrollThumbState?.get("files-list")?.dragging, true);

  // R4 Mutation 4 + R4 Finding 4 (Part B):
  // 1) Test padded 160/150 native viewport (offset 977) alongside 160/160 -> thumb STILL ends at 150!
  let handleViewH = 150;
  sb2.view.treeScroll.viewport_size = () => { viewportReads++; return { width: 260, height: handleViewH }; };
  handleY = 977;
  await dragEnv.advanceTimers(16);
  sb2.render();
  const paddedThumbAtEnd = find(createdThumbs[0].view.render(), "files-list-scroll-thumb");
  assert.equal(paddedThumbAtEnd.styles.top[0] + paddedThumbAtEnd.styles.h[0], 150,
    "padded 160/150 viewport still compensates viewportExtra=10 so thumb ends at 150 (R4 Mut 4)");
  // 2) Active hover tracker detects native viewport shrink (160 -> 120) with STATIONARY offset (967),
  // updating maximum 967 -> 1007 and notifying parent on edge crossing with 1 read per getter!
  handleViewH = 160;
  handleY = 967;
  await dragEnv.advanceTimers(16);
  assert.equal(sb2.view.treeEdges.maximum, 967);
  assert.equal(sb2.view.treeEdges.bottom, false);
  offsetReads = contentReads = viewportReads = 0;
  const parentBeforeViewShrink = parentNotifies;
  handleViewH = 120; // offset stays stationary at 967!
  await dragEnv.advanceTimers(16);
  assert.equal(offsetReads, 1, "stationary-offset viewport shrink reads offset() once");
  assert.equal(contentReads, 1);
  assert.equal(viewportReads, 1);
  assert.equal(sb2.view.treeEdges.maximum, 1007, "hover tracker updates maximum 967 -> 1007 on viewport shrink (R4 F4)");
  assert.equal(sb2.view.treeEdges.bottom, true, "hover tracker flips bottom fade ON when viewport shrinks at offset 967");
  assert.equal(parentNotifies, parentBeforeViewShrink + 1, "hover tracker notifies parent on viewport-change edge crossing");
  handleViewH = 160;
  sb2.view.treeScroll.viewport_size = () => { viewportReads++; return { width: 260, height: handleViewH }; };

  // R2 Finding 9: empty-state unmount cancels files-list tracker while PRESERVING active header chooser (files-folder-menu-list)!
  dragEnv.store.set("echo-files.editors", Array.from({ length: 12 }, (_, i) => ({
    bundle: `com.test.editor${i}`, name: `Editor ${i}`,
  })));
  const withChooserFrame = sb2.render();
  find(withChooserFrame, "files-folder").handlers.on_open_change(true, sb2.cx);
  const openChooserFrame = sb2.render();
  const chooserScroll = find(openChooserFrame, "files-folder-menu-list");
  assert.ok(chooserScroll, "header folder chooser renders scrollable files-folder-menu-list");
  chooserScroll.handlers.on_scroll_wheel({ delta: { y: -24 } }, sb2.cx);
  assert.ok(sb2.view._scrollThumbState?.get("files-folder-menu-list")?.timer,
    "header chooser scrollbar tracker active before empty state");

  // Transition tree to error state while BOTH files-list AND files-folder-menu-list trackers are active!
  const hoverNativeBarBeforeError = find(hoverFrame, "files-list-native-scrollbar");
  sb2.view.treeError = "disk offline";
  sb2.render();
  assert.equal(sb2.view._scrollThumbState?.get("files-list"), undefined, "unmount retires files-list tracker");
  assert.ok(sb2.view._scrollThumbState?.get("files-folder-menu-list")?.timer,
    "empty/error tree unmount must NOT cancel active files-folder-menu-list chooser tracker (Finding 9)");
  // Captured hover-mode native scrollbar drag handler from before error unmount must NOT restart retired tracker!
  hoverNativeBarBeforeError.handlers["on_mouse_down:left"]({}, sb2.cx);
  assert.equal(sb2.view._scrollThumbState?.get("files-list"), undefined,
    "retired hover-mode scrollbar mouse-down must NOT restart cancelled files-list tracker");

  // R2 Finding 8 + R3 Finding 4 + R3 Finding 5 + R3 Mutation D:
  // default-mode (hoverScrollbars=false, glassInspector=true) with EQUAL owner/list 160pt viewports, native end 967,
  // synchronous flush on mouse-up between 16ms ticks, AND retired viewport after error state cannot restart drag interval!
  const sbDef = await dragEnv.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: false });
  await flushMicrotasks(12);
  let defY = 0;
  sbDef.view.treeScroll.offset = () => ({ x: 0, y: defY });
  sbDef.view.treeScroll.content_size = () => ({ width: 260, height: 1127 });
  sbDef.view.treeScroll.viewport_size = () => ({ width: 260, height: 160 });
  const defFrame1 = sbDef.render();
  find(defFrame1, "files-list-viewport").handlers.on_size_change({ width: 260, height: 160 }, sbDef.cx);
  const defFrame2 = sbDef.render();
  const defBarWrap = find(defFrame2, "files-list-default-scrollbar");
  assert.ok(defBarWrap, "default-mode glass sidebar mounts default edge-tracking wrapper");
  const nativeBar = find(defBarWrap, "files-list");
  assert.equal(nativeBar?.kind, "scrollbar");
  assert.equal(nativeBar?.styles?.mode, undefined, "default native bar keeps automatic theme visibility (no forced mode)");
  assert.equal(find(defFrame2, "scroll-edge-top"), null);
  assert.ok(find(defFrame2, "scroll-edge-bottom"));

  defBarWrap.handlers["on_mouse_down:left"]({}, sbDef.cx);
  const defNotifiesBefore = sbDef.cx.notifies;
  defY = 967;
  await dragEnv.advanceTimers(32); // BEFORE any explicit sbDef.render()!
  assert.ok(sbDef.cx.notifies > defNotifiesBefore,
    "default-mode native thumb drag must notify parent on edge crossing at 967 BEFORE explicit render (Finding 8 & R3 F4)");
  assert.equal(sbDef.view.treeEdges.top, true);
  assert.equal(sbDef.view.treeEdges.bottom, false);
  const defFrameBottom = sbDef.render();
  assert.ok(find(defFrameBottom, "scroll-edge-top"), "default-mode drag reveals top fade");
  assert.equal(find(defFrameBottom, "scroll-edge-bottom"), null, "default-mode drag hides bottom fade at native end 967");
  defBarWrap.handlers["on_window_mouse_up:left"]({}, sbDef.cx);
  assert.equal(sbDef.view.treeEdgeDrag, null, "releasing default-mode drag cancels tracking timer");

  // R4 Finding 4 (Part B in default mode): stationary offset (967) with native viewport shrink (160 -> 120)
  // updates maximum 967 -> 1007 and notifies parent!
  let defViewH = 160;
  sbDef.view.treeScroll.viewport_size = () => ({ width: 260, height: defViewH });
  defBarWrap.handlers["on_mouse_down:left"]({}, sbDef.cx);
  defY = 967;
  await dragEnv.advanceTimers(16);
  assert.equal(sbDef.view.treeEdges.maximum, 967);
  assert.equal(sbDef.view.treeEdges.bottom, false);
  const defNotifiesBeforeViewShrink = sbDef.cx.notifies;
  defViewH = 120; // offset remains stationary at 967!
  await dragEnv.advanceTimers(16);
  assert.equal(sbDef.view.treeEdges.maximum, 1007, "default tracker updates maximum 967 -> 1007 on viewport shrink (R4 F4)");
  assert.equal(sbDef.view.treeEdges.bottom, true);
  assert.ok(sbDef.cx.notifies > defNotifiesBeforeViewShrink, "default tracker notifies parent on viewport-change edge crossing");
  defBarWrap.handlers["on_window_mouse_up:left"]({}, sbDef.cx);
  defViewH = 160;

  // R3 Mutation D: change handle across edge between 16ms sample and mouse-up -> synchronous flush + cancel BEFORE render!
  defBarWrap.handlers["on_mouse_down:left"]({}, sbDef.cx);
  assert.ok(sbDef.view.treeEdgeDrag);
  defY = 0; // move back to top WITHOUT advancing 16ms timer!
  const flushNotifiesBefore = sbDef.cx.notifies;
  defBarWrap.handlers["on_window_mouse_up:left"]({}, sbDef.cx);
  assert.equal(sbDef.view.treeEdges.top, false, "mouse-up flushes final native offset synchronously (top=false)");
  assert.equal(sbDef.view.treeEdges.bottom, true, "mouse-up flushes final native offset synchronously (bottom=true)");
  assert.ok(sbDef.cx.notifies > flushNotifiesBefore, "mouse-up final offset flush notifies parent synchronously on crossing");
  assert.equal(sbDef.view.treeEdgeDrag, null, "mouse-up cancels drag timer synchronously");

  // R3 Finding 5 + R4 Mutation 3: error unmount retires viewport mount token (1); clearing error remounts in SAME session
  // with a NEW token (2) so pre-error mount-1 scrollbar AND click callbacks stay inert while mount-2 acts cleanly!
  const defListBeforeError = find(defFrame2, "files-list");
  sbDef.view.treeError = "disk offline";
  sbDef.render();
  defBarWrap.handlers["on_mouse_down:left"]({}, sbDef.cx);
  assert.equal(sbDef.view.treeEdgeDrag, null, "retired viewport default bar mouse-down must NOT restart cancelled interval");
  await dragEnv.advanceTimers(1000);
  assert.equal(sbDef.view.treeEdgeDrag, null, "no drag interval active 1s after stale mouse-down on retired viewport");

  // Remount in the SAME session after error clears:
  sbDef.view.treeError = null;
  sbDef.view.listingVersion++;
  const defRemountFrame = sbDef.render();
  const ovBeforePreError = dragEnv.overlays.length, ranBeforePreError = dragEnv.ran.length;
  defBarWrap.handlers["on_mouse_down:left"]({}, sbDef.cx);
  defListBeforeError.handlers.on_item_click("files-row-file-00.js", sbDef.cx);
  defListBeforeError.handlers.on_item_secondary_click("files-row-file-00.js", {}, sbDef.cx);
  assert.equal(sbDef.view.treeEdgeDrag, null, "pre-error mount-1 scrollbar stays inert after same-session remount (R4 Mut 3)");
  assert.equal(dragEnv.ran.length, ranBeforePreError, "pre-error mount-1 click stays inert after same-session remount");
  assert.equal(dragEnv.overlays.length, ovBeforePreError, "pre-error mount-1 menu stays inert after same-session remount");
  // New mount-2 acts cleanly; AND R5 Finding 5 (same-mount delayed release from drag-1 wrapper must NOT stop drag 2!):
  const defMount2Bar1 = find(defRemountFrame, "files-list-default-scrollbar");
  defMount2Bar1.handlers["on_mouse_down:left"]({}, sbDef.cx);
  assert.ok(sbDef.view.treeEdgeDrag, "new mount-2 scrollbar acts cleanly after remount");
  const defMount2Bar2 = find(sbDef.render(), "files-list-default-scrollbar");
  defMount2Bar2.handlers["on_window_mouse_up:left"]({}, sbDef.cx); // replacement wrapper releases drag 1
  assert.equal(sbDef.view.treeEdgeDrag, null, "replacement default wrapper releases drag 1");
  const defMount2Bar3 = find(sbDef.render(), "files-list-default-scrollbar");
  defMount2Bar3.handlers["on_mouse_down:left"]({}, sbDef.cx); // start drag 2
  assert.ok(sbDef.view.treeEdgeDrag);
  defMount2Bar1.handlers["on_window_mouse_up:left"]({}, sbDef.cx); // delayed release from drag-1 owner!
  assert.ok(sbDef.view.treeEdgeDrag, "delayed release from drag-1 default wrapper must NOT stop drag 2 on same mount (R5 F5)");
  defMount2Bar3.handlers["on_window_mouse_up:left"]({}, sbDef.cx);
  assert.equal(sbDef.view.treeEdgeDrag, null);
  find(defRemountFrame, "files-list").handlers.on_item_secondary_click("files-row-file-00.js", {}, sbDef.cx);
  assert.equal(dragEnv.overlays.length, ovBeforePreError + 1, "new mount-2 menu opens cleanly after remount");
  await sbDef.close();

  // R4 Finding 4 (Part A) + R5 Finding 6 (stationary hover thumb) + R5 Mutation 1 (direct scroll-sync prime dispatch):
  // Reduce Motion folder open in BOTH modes with stale native handle content_size=160 must paint bottom fade AND
  // stationary hover thumb immediately on frame 1, AND direct dispatch of captured files-scroll-sync prime reconciles
  // authoritative native metrics BEFORE any next render!
  for (const [glassInspector, hoverScrollbars] of [[true, false], [true, true], [false, true]]) {
    const staleListings = {
      "/repo": [["d", "Big"], ["f", "a.js"], ["f", "b.js"]],
      "/repo/Big": Array.from({ length: 40 }, (_, i) => ["f", `item-${String(i).padStart(2, "0")}.js`]),
    };
    const staleEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), staleListings[args.at(-1)] ?? []);
        return ok("");
      },
    });
    staleEnv.store.set("echo.system", { reduceMotion: true });
    const sbStale = await staleEnv.mount("echo-files", { mode: "sidebar", glassInspector, hoverScrollbars });
    await flushMicrotasks(12);
    let nativeContentH = 160;
    sbStale.view.treeScroll.offset = () => ({ x: 0, y: 0 });
    sbStale.view.treeScroll.content_size = () => ({ width: 260, height: nativeContentH });
    sbStale.view.treeScroll.viewport_size = () => ({ width: 260, height: 160 });
    const fInit = sbStale.render();
    if (glassInspector) find(fInit, "files-list-viewport").handlers.on_size_change({ width: 260, height: 160 }, sbStale.cx);
    if (hoverScrollbars) {
      find(fInit, "files-list-viewport").handlers.on_hover(true, sbStale.cx);
    }
    const fShort = sbStale.render();
    if (glassInspector) assert.equal(find(fShort, "scroll-edge-bottom"), null, "initially short list has no bottom fade");
    if (hoverScrollbars) assert.equal(find(fShort, "files-list-scroll-thumb"), null, "fitting list paints no hover thumb");
    // Open Big (40 children => ~1,216pt) while native handle STILL reports stale 160pt!
    sbStale.view.toggleFolder("Big", sbStale.cx);
    await flushMicrotasks(12);
    const fAfterOpen = sbStale.render();
    if (glassInspector) {
      assert.ok(find(fAfterOpen, "scroll-edge-bottom"),
        `Reduce Motion open (hover=${hoverScrollbars}) must show bottom fade immediately despite stale 160pt handle (R4 F4)`);
      assert.ok(sbStale.view.treeEdges.content > 1100);
    }
    if (hoverScrollbars) {
      assert.ok(find(fAfterOpen, "files-list-scroll-thumb"),
        `stationary hover (glass=${glassInspector}) over fitting->overflowing content paints hover thumb immediately (R5 F6)`);
    }
    // R5 Mutation 1: capture files-scroll-sync prime, update handle to authoritative 1240pt, dispatch prime DIRECTLY
    // without calling render(), and verify stale marker clears & authoritative content reconciles BEFORE next render!
    const syncPrime = findAll(fAfterOpen, n => typeof n.elementId === "string" && n.elementId.startsWith("files-scroll-sync-"))[0];
    assert.ok(syncPrime, `files-scroll-sync prime mounted (glass=${glassInspector}, hover=${hoverScrollbars}) (R5 Mut 1)`);
    nativeContentH = 1240;
    const notifiesBeforeSyncPrime = sbStale.cx.notifies;
    syncPrime.handlers.on_size_change({}, sbStale.cx);
    await staleEnv.advanceTimers(0);
    assert.equal(sbStale.view.treeStaleNativeContent, null, "scroll-sync prime clears stale marker before next render");
    if (glassInspector) assert.equal(sbStale.view.treeEdges.content, 1240, "scroll-sync prime reconciles authoritative handle content before next render");
    if (hoverScrollbars) {
      assert.ok(sbStale.cx.notifies > notifiesBeforeSyncPrime, "scroll-sync prime notifies when authoritative content adjusts hover thumb");
    }
    await sbStale.close();
  }

  // R6 Mutation 2: when retained thumbEntity is ALREADY mounted (needsMount=false), dispatching captured
  // files-scroll-sync prime directly invalidates THAT specific thumbEntity and paints reconciled geometry WITHOUT a parent render!
  {
    const entThumbListings = {
      "/repo": [["d", "Big"], ["f", "a.js"], ["f", "b.js"]],
      "/repo/Big": Array.from({ length: 12 }, (_, i) => ["f", `item-${String(i).padStart(2, "0")}.js`]),
    };
    const entThumbEnv = createHostEnv({
      inspectorOpen: true,
      exec: (bin, args) => {
        if (bin === "sh" && args[2] === "files") return makeListing(args.at(-1), entThumbListings[args.at(-1)] ?? []);
        return ok("");
      },
    });
    entThumbEnv.store.set("echo.system", { reduceMotion: true });
    const sbThumb = await entThumbEnv.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: true });
    await flushMicrotasks(12);
    const thumbEntities = [];
    let thumbEntityNotifies = 0, parentOnlyNotifies = 0;
    sbThumb.cx.new = (ViewClass, props) => {
      const inst = new ViewClass();
      inst.init?.(props);
      const entity = { view: inst, released: false, release() { this.released = true; } };
      thumbEntities.push(entity);
      return entity;
    };
    const origThumbNotify = sbThumb.cx.notify.bind(sbThumb.cx);
    sbThumb.cx.notify = (entity) => {
      if (entity) {
        if (entity === thumbEntities[0]) thumbEntityNotifies++;
        return;
      }
      parentOnlyNotifies++;
      origThumbNotify();
    };
    let nativeContentH = 160;
    sbThumb.view.treeScroll.offset = () => ({ x: 0, y: 0 });
    sbThumb.view.treeScroll.content_size = () => ({ width: 260, height: nativeContentH });
    sbThumb.view.treeScroll.viewport_size = () => ({ width: 260, height: 160 });
    const f1 = sbThumb.render();
    const vpThumb = find(f1, "files-list-viewport");
    vpThumb.handlers.on_size_change({ width: 260, height: 160 }, sbThumb.cx);
    vpThumb.handlers.on_hover(true, sbThumb.cx);
    // Mount retained thumbEntity via wheel scroll before opening Big!
    vpThumb.handlers.on_scroll_wheel({ delta: { y: -10 } }, sbThumb.cx);
    assert.equal(thumbEntities.length, 1, "retained PillScrollbarThumbView entity created");
    sbThumb.render(); // mounts thumbEntity -> needsMount becomes false!
    assert.equal(sbThumb.view._scrollThumbState?.get("files-list")?.needsMount, false);
    // Open Big (12 children -> virtual totalHeight ~427pt, thumbH ~54pt > 24pt min) while handle still reports stale 160pt:
    sbThumb.view.toggleFolder("Big", sbThumb.cx);
    await flushMicrotasks(12);
    const fOpenThumb = sbThumb.render();
    const syncPrimeEntity = findAll(fOpenThumb, n => typeof n.elementId === "string" && n.elementId.startsWith("files-scroll-sync-"))[0];
    assert.ok(syncPrimeEntity, "scroll-sync prime mounted alongside retained thumbEntity");
    const thumbBeforeSync = find(thumbEntities[0].view.render(), "files-list-scroll-thumb");
    assert.ok(thumbBeforeSync, "thumbEntity paints thumb immediately from virtual contentSize");
    // Now update native handle to authoritative 800pt (thumbH ~29pt < ~54pt, above 24pt min) and dispatch prime WITHOUT parent render!
    nativeContentH = 800;
    const entityNotifiesBefore = thumbEntityNotifies;
    const parentNotifiesBefore = parentOnlyNotifies;
    syncPrimeEntity.handlers.on_size_change({}, sbThumb.cx);
    await entThumbEnv.advanceTimers(0);
    assert.equal(thumbEntityNotifies, entityNotifiesBefore + 1,
      "scroll-sync prime must specifically notify retained thumbEntity without needing a parent render (R6 Mut 2)");
    assert.equal(parentOnlyNotifies, parentNotifiesBefore, "edge state unchanged so parent is not needlessly re-rendered");
    const thumbAfterSync = find(thumbEntities[0].view.render(), "files-list-scroll-thumb");
    assert.ok(thumbAfterSync, "thumbEntity still renders thumb after reconciliation");
    assert.ok(thumbAfterSync.styles.h[0] < thumbBeforeSync.styles.h[0],
      `thumbEntity paints reconciled 800pt thumb height (${thumbAfterSync.styles.h[0]} < ${thumbBeforeSync.styles.h[0]}) (R6 Mut 2)`);
    await sbThumb.close();
  }

  // Also test close() between RefreshRows prime and dispatch AND during active fade/collapse timer.
  sb2.view.treeError = null;
  sb2.view.listingVersion++;
  sb2.render();
  dragEntries = dragEntries.slice(1);
  sb2.view.refresh(sb2.cx, true);
  await flushMicrotasks(12);
  const preCloseFrame = sb2.render();
  const preCloseDriver = find(preCloseFrame, `files-refresh-${sb2.view.treeMotion.token}`);
  assert.ok(preCloseDriver);
  const activeFadeSb = await dragEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await flushMicrotasks(12);
  activeFadeSb.render();
  dragEntries = dragEntries.slice(1);
  activeFadeSb.view.refresh(activeFadeSb.cx, true);
  await flushMicrotasks(12);
  activeFadeSb.render();
  await activeFadeSb.pumpLayout();
  assert.ok(activeFadeSb.view.treeMotion.timer, "RefreshRows fade timer is active before close()");
  const fadeTimer = activeFadeSb.view.treeMotion.timer;
  await activeFadeSb.close();
  assert.equal(fadeTimer.cancelled, true, "close() must cancel active RefreshRows timer");

  await sb2.close();
  assert.equal(sb2.view._scrollThumbState?.size ?? 0, 0, "close() retires all scroll thumb trackers including chooser");
  const notifiesAfterClose = sb2.cx.notifies;
  const totalTimersAfterClose = dragEnv.timers.length;
  preCloseDriver.handlers.on_size_change({}, sb2.cx);
  await dragEnv.advanceTimers(0);
  assert.equal(sb2.cx.notifies, notifiesAfterClose, "captured driver prime after close() must not notify");
  assert.equal(dragEnv.timers.length, totalTimersAfterClose + 1, "captured driver prime after close() schedules no RefreshRows timer");
  assert.equal(dragEnv.activeTimers().length, 0, "no active timers remain after close()");
});

test("Files sidebar check-mode purity holds across listing changes, tree-to-empty transitions, shared inspector enter seed, and loading hint", async () => {
  const env = createHostEnv({ checking: true, inspectorOpen: true });
  // R2 Finding 10: seed a valid shared inspector enter transition BEFORE mounting!
  env.store.set("echo.inspector-motion", {
    kind: "enter",
    view: "files",
    space: "space-1",
    serial: 123,
    seed: true,
    at: env.now,
  });
  const sb = await env.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: true });
  sb.view.root = "/repo";
  sb.view.key = sb.view.placeKey();
  sb.view.entries.set("", Array.from({ length: 20 }, (_, i) => ({ name: `f-${i}.js`, dir: false })));
  sb.view.listingVersion = 1;
  const frame1 = await sb.pumpLayout();
  assert.ok(find(frame1, "files-list"));
  assert.equal(find(frame1, "inspector-motion-123"), null,
    "checking mode must NOT mount inspector-motion-123 prime for shared inspector seed (Finding 10)");

  // Mutate listing while checking (seeds RefreshRows effects) -> must NOT mount files-refresh driver!
  sb.view.entries.set("", Array.from({ length: 10 }, (_, i) => ({ name: `f-${i}.js`, dir: false })));
  sb.view.listingVersion = 2;
  const frame2 = await sb.pumpLayout();
  assert.equal(find(frame2, `files-refresh-${sb.view.treeMotion.token}`), null, "checking mode must never mount RefreshRows driver");

  // Transition tree -> files-unavailable AND tree -> files-empty -> must NOT mount Crossfade files-arrival-fade prime!
  sb.view.treeError = "offline";
  const frame3 = await sb.pumpLayout();
  assert.ok(find(frame3, "files-unavailable"));
  assert.equal(findAll(frame3, n => typeof n.elementId === "string" && n.elementId.startsWith("files-arrival-fade-")).length, 0,
    "checking mode must never mount Crossfade arrival prime");
  sb.view.treeError = null;
  sb.view.treeMotion.effects.clear();
  sb.view.entries.set("", []);
  sb.view.listingVersion = 3;
  const frame4 = await sb.pumpLayout();
  assert.ok(find(frame4, "files-empty"));
  assert.equal(findAll(frame4, n => typeof n.elementId === "string" && n.elementId.startsWith("files-arrival-fade-")).length, 0,
    "checking mode must never mount Crossfade arrival prime on empty transition");

  // R2 Finding 10: seeded cold-read loading hint in checking mode must render statically (no loadingFade read-fade-* prime)!
  sb.view.entries.clear();
  sb.view.treeSession = { showHint: true };
  sb.view.listingVersion = 4;
  const frame5 = await sb.pumpLayout();
  assert.ok(find(frame5, "files-reading"), "loading hint renders statically while checking");
  assert.equal(findAll(frame5, n => typeof n.elementId === "string" && n.elementId.startsWith("read-fade-")).length, 0,
    "checking mode must never mount loadingFade prime");

  // R3 Finding 7: check-mode composer open AND close transitions render statically with ZERO primes and ZERO timers!
  sb.view.entries.set("", Array.from({ length: 10 }, (_, i) => ({ name: `f-${i}.js`, dir: false })));
  sb.view.listingVersion = 5;
  await sb.pumpLayout();
  sb.view.composer = { space: "space-1", target: { relative: "f-0.js", on: null }, address: "agent-1", sending: false };
  const frameCompOpen = await sb.pumpLayout();
  assert.ok(find(frameCompOpen, "files-composer"), "composer renders statically while checking");
  assert.equal(findAll(frameCompOpen, n => typeof n.elementId === "string" && n.elementId.startsWith("files-composer-disclosure-")).length, 0,
    "checking mode must never mount composer disclosure prime on open (R3 Finding 7)");
  sb.view.composer = null;
  const frameCompClose = await sb.pumpLayout();
  assert.equal(find(frameCompClose, "files-composer"), null, "composer closes statically while checking");
  assert.equal(findAll(frameCompClose, n => typeof n.elementId === "string" && n.elementId.startsWith("files-composer-disclosure-")).length, 0,
    "checking mode must never mount composer disclosure prime on close");

  assert.equal(env.execs.length, 0, "checking mode runs zero execs");
  assert.equal(env.watches.length, 0, "checking mode opens zero watches");
  assert.equal(env.timers.length, 0, "checking mode creates zero timers total");
  assert.equal(sb.view.treeFrames ?? null, null);
  await sb.close();
});
