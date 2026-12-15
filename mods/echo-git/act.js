import { openDiff } from "./preview.js";
import { exec, notify, setShared, shared, openOverlay, run, spaces } from "herdr";
import { dialogFor, dialogHeight, doneText } from "./git.js";
import { executeAction, verifyAction } from "./execute.js";
import { visibleExec, whenWindowVisible, windowVisible, inspectorStack, narrowDialog, safeZoom, showInspector } from "./hig-ui.js";

// Runs an action's git commands in order, stopping at the first failure. Every
// graph copy refreshes after, whether or not its folder watch saw the change.
export async function perform(action, values, ctx, { toast = true } = {}) {
  try {
    const dispatch = (...args) => {
      if (windowVisible()) return exec(...args);
      return whenWindowVisible(async () => {
        const stale = await verifyAction(action, values, ctx, visibleExec);
        if (stale) throw new Error(stale.message);
        return dispatch(...args);
      });
    };
    const result = await whenWindowVisible(() => executeAction(action, values, ctx, dispatch));
    if (!result.ok) {
      if (toast) notify({ title: "Couldn't do that", body: result.message, level: "error" });
      return result;
    }
    notify({ title: doneText(action, values), level: "success", timeout: 3000 });
    // A Manygit row that failed in Fetch all reads as fetched again.
    if (action.type === "fetch") setShared("echo-git.fetched", { root: ctx.root, at: Date.now() });
    return { ok: true };
  } catch (e) {
    const message = String(e?.message ?? e);
    if (toast) notify({ title: "Git didn't run", body: message, level: "error" });
    return { ok: false, message };
  } finally {
    setShared("echo-git.changed", Date.now());
  }
}

// Opens the action's dialog; false when it has none and should run at once.
export function openDialog(action, ctx) {
  const spec = dialogFor(action, ctx);
  if (!spec) return false;
  const viewport = window.viewport_size?.();
  const maxHeight = (viewport?.height ?? Infinity) / safeZoom() - 24;
  const height = Math.min(dialogHeight(spec, narrowDialog()) + 64, Math.max(280, Math.floor(maxHeight)));
  openOverlay({ mod: "echo-git", kind: "dialog", frame: "none", width: 484, height, props: { role: "dialog", action, ctx } });
  return true;
}

export function showChanges() {
  setShared("echo-git.reveal-changes", Date.now());
  if (shared("layout") === "echo") showInspector("source-control");
  else {
    run("layout.select", { stack: inspectorStack()?.id ?? "inspector", child: "source-control" });
    run("layout.show", { id: "inspector" });
  }
}

// Use the same per-space preview contract as Files and Changes; only the
// small selection crosses mods, never the patch or the working file contents.
export function openFileDiff(root, on, graphLocation, commit, file) {
  const space = spaces().find(s => s.active);
  if (!space || !root || !file?.path) return;
  const now = Date.now();
  const source = { cwd: root, on: on ?? null };
  const selection = {
    context: JSON.stringify(source), root, on: source.on, graphLocation, path: file.path, at: now,
    scope: commit.uncommitted ? "worktree" : "commit",
    file: { ...file, fresh: Boolean(commit.uncommitted && (file.untracked || !commit.parents.length)) },
    commit: commit.uncommitted ? null : { hash: commit.hash, short: commit.hash.slice(0, 8), subject: commit.subject },
  };
  openDiff(space, source, selection);
}


export function openWorkingFile(root, on, file) {
  const space = spaces().find(space => space.active);
  if (!space || !root || !file?.path) return;
  openOverlay({ mod: "echo-files", kind: "popup", frame: "none", width: 1, height: 1,
    props: { mode: "open-file", space: space.id,
      file: { path: `${root}/${file.path}`, root, on: on ?? null } } });
}
