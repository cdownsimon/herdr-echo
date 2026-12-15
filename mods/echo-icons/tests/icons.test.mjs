import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";

const MOD_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const MODS_DIR = path.resolve(MOD_DIR, "..");
const ICONS_DIR = path.join(MOD_DIR, "icons");
const UI_DIR = path.join(MOD_DIR, "ui");

const EXPECTED_UI = [
  "archive", "branch", "changes", "check", "chevron-down", "chevron-right", "clock",
  "file-text", "folder", "git-branch", "git-compare", "globe", "layers",
  "panel-bottom", "panel-right", "pin", "pin-off", "plus", "search",
  "server", "settings", "spinner", "square", "square-pen", "terminal", "x",
];

const sha256 = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function collectIconIds(table) {
  const ids = new Set([table.file, table.folder]);
  for (const map of [
    table.fileNames,
    table.fileExtensions,
    table.folderNames,
    table.open,
    table.light?.fileNames,
    table.light?.fileExtensions,
    table.light?.folderNames,
  ]) {
    for (const val of Object.values(map ?? {})) ids.add(val);
  }
  for (const key of Object.keys(table.open ?? {})) ids.add(key);
  return ids;
}

async function loadFileIconsModule() {
  const source = fs.readFileSync(path.join(MOD_DIR, "file-icons.js"), "utf8");
  const ctx = vm.createContext({});
  const mod = new vm.SourceTextModule(source, { context: ctx, identifier: "file-icons.js" });
  const herdrStub = new vm.SyntheticModule(["appHome", "readTextFile", "watchFolder"], function () {
    this.setExport("appHome", () => "/app");
    this.setExport("readTextFile", async () => null);
    this.setExport("watchFolder", async () => new Promise(() => {}));
  }, { context: ctx });
  await mod.link(spec => {
    if (spec === "herdr") return herdrStub;
    throw new Error(`Unexpected import: ${spec}`);
  });
  await mod.evaluate();
  return mod.namespace;
}

describe("echo-icons", () => {
  it("ships every icon referenced in icons.json with zero orphans and all 26 UI chrome SVGs", () => {
    const table = JSON.parse(fs.readFileSync(path.join(MOD_DIR, "icons.json"), "utf8"));
    assert.equal(table.source, "Echo Icons 1.0.0");

    const referenced = collectIconIds(table);
    const onDisk = new Set(fs.readdirSync(ICONS_DIR).filter(f => f.endsWith(".svg")).map(f => f.slice(0, -4)));

    const missing = [...referenced].filter(id => !onDisk.has(id));
    const orphans = [...onDisk].filter(id => !referenced.has(id));
    assert.deepEqual(missing, [], `Missing file/folder SVGs: ${missing.join(", ")}`);
    assert.deepEqual(orphans, [], `Unreferenced orphan SVGs: ${orphans.join(", ")}`);
    assert.equal(onDisk.size, 1184);

    const uiOnDisk = fs.readdirSync(UI_DIR).filter(f => f.endsWith(".svg")).map(f => f.slice(0, -4)).sort();
    assert.deepEqual(uiOnDisk, EXPECTED_UI);
  });

  it("validates all 1,210 SVGs are pure geometric SVG without filters or placeholder tokens", () => {
    const allSvgs = [
      ...fs.readdirSync(ICONS_DIR).filter(f => f.endsWith(".svg")).map(f => path.join(ICONS_DIR, f)),
      ...fs.readdirSync(UI_DIR).filter(f => f.endsWith(".svg")).map(f => path.join(UI_DIR, f)),
    ];
    assert.equal(allSvgs.length, 1210);
    for (const file of allSvgs) {
      const svg = fs.readFileSync(file, "utf8").trim();
      assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"), `Malformed wrapper: ${file}`);
      assert.ok(svg.includes('viewBox="'), `Missing viewBox: ${file}`);
      assert.equal(svg.includes("undefined"), false, `Contains undefined: ${file}`);
      assert.equal(svg.includes("NaN"), false, `Contains NaN: ${file}`);
      assert.equal(/<filter\b/i.test(svg), false, `Contains <filter>: ${file}`);
    }
  });

  it("keeps all 3 file-icons.js copies byte-for-byte identical", () => {
    const copies = [
      path.join(MODS_DIR, "echo-icons", "file-icons.js"),
      path.join(MODS_DIR, "echo-files", "files", "file-icons.js"),
      path.join(MODS_DIR, "echo-git", "changes", "file-icons.js"),
    ];
    const hashes = copies.map(sha256);
    assert.equal(new Set(hashes).size, 1, "All 3 file-icons.js copies must be byte-for-byte identical");
  });

  it("resolves dark, light, closed, open, multi-part, and longest-extension paths under echo-icons", async () => {
    const { fileIcon, isLight } = await loadFileIconsModule();
    const table = JSON.parse(fs.readFileSync(path.join(MOD_DIR, "icons.json"), "utf8"));

    assert.equal(isLight("#fbfbfd"), true);
    assert.equal(isLight("#191a1e"), false);
    assert.equal(fileIcon(table, "src", { dir: true }), "mods/echo-icons/icons/folder-src.svg");
    assert.equal(fileIcon(table, "src", { dir: true, open: true }), "mods/echo-icons/icons/folder-src-open.svg");
    assert.equal(fileIcon(table, "repo/.github/workflows", { dir: true }), "mods/echo-icons/icons/folder-gh-workflows.svg");
    assert.equal(fileIcon(table, "app/main.ts"), "mods/echo-icons/icons/typescript.svg");
    assert.equal(fileIcon(table, "app/main.spec.ts"), "mods/echo-icons/icons/test-ts.svg");
    assert.equal(fileIcon(table, ".cursorrules", { light: false }), "mods/echo-icons/icons/cursor.svg");
    assert.equal(fileIcon(table, ".cursorrules", { light: true }), "mods/echo-icons/icons/cursor_light.svg");
  });
});
