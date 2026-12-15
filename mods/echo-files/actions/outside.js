import { visibleExec, visibleKnownAgents } from "../hig-ui.js";
// The world outside Herdr: code editors, Finder and the clipboard. This computer only: a
// path on another machine means nothing to an app here.
import { appHome, readTextFile, setShared, shared, window } from "herdr";
import { EDITORS } from "../files/model.js";

const FOUND = "echo-files.editors";
const ERROR = "echo-files.error";

export const agentCacheKey = on => "echo-files.new-agents." + (on ?? "");

export const foundEditors = () => shared(FOUND) ?? [];

export const outsideMethods = {
  // One lookup per app ID, done once: Spotlight knows apps wherever they're installed.
  findEditors(cx, extra = []) {
    if (window()?.platform === "windows") return;
    cx.spawn(async (cx) => {
      const found = await Promise.all([...EDITORS, ...extra].map(async editor => {
        const r = await visibleExec(
          "mdfind",
          [`kMDItemCFBundleIdentifier == '${String(editor.bundle).replace(/'/g, "")}'`],
          {},
        ).catch(() => null);
        return r?.code === 0 && r.stdout.trim() ? editor : null;
      }));
      setShared(FOUND, found.filter(Boolean));
      if (!this.isClosed) cx.notify();
    });
  },

  // Show diff is only offered where Source Control can answer it.
  findSourceControl(cx) {
    cx.spawn(async (cx) => {
      const manifest = await readTextFile(`${appHome()}/mods/echo-git/mod.json`).catch(
        () => null,
      );
      setShared("echo-files.has-changes", Boolean(manifest));
      if (!this.isClosed) cx.notify();
    });
  },

  findNewAgents(on, cx) {
    const key = agentCacheKey(on);
    const sequenceKey = "echo-files.agent-request." + (on ?? "");
    const sequence = (shared(sequenceKey) ?? 0) + 1;
    setShared(sequenceKey, sequence);
    cx.spawn(async (cx) => {
      let choices;
      try {
        const known = await visibleKnownAgents({ on: on ?? null });
        choices = known.filter(a => a.installed).map(({ key, name, run, icon, tint }) => ({ key, name, run, icon, tint }));
      } catch {
        return;
      }
      if (shared(sequenceKey) !== sequence) return;
      setShared(key, choices);
      if (!this.isClosed) cx.notify();
    });
  },

  async outside(args, what) {
    const r = await visibleExec("open", args, {}).catch((e) => ({ code: 1, stderr: String(e) }));
    if (r.code !== 0) setShared(ERROR, `Could not ${what}: ${r.stderr?.trim() || "it failed"}`);
    else setShared(ERROR, null);
  },

  openInEditor(editor, path) {
    return this.outside(["-b", editor.bundle, path], `open it in ${editor.name}`);
  },

  openWithDefault(path) {
    return this.outside([path], "open it");
  },

  revealInFinder(path) {
    return this.outside(["-R", path], "show it in Finder");
  },
};
