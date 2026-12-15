import { panes, shared, spaces } from "herdr";
import { directoryMissing, InspectorReads, InspectorSnapshots, knownFolder, MISSING_FOLDER, rememberFolder, resolveFolder } from "./hig-ui.js";
import { location, readFolder } from "./graph.js";
import { gitError, missingRepository, READ, repositoryTop } from "./git.js";
import { readBranchAndRepo, readStatus } from "./changes/git/reads.js";

export const SOURCE_SCOPE = "echo.source-snapshot-scope";
export const SOURCE_REVISION = "echo.source-snapshot-revision";
export const GRAPH_PAGE = 300;
const FIRST_LOAD_LIMIT = 500;
const sourceKey = ({ cwd, on, scope }) => JSON.stringify([knownFolder(cwd, on), on, scope]);
const owners = new Set();
const foregroundOwners = new Set();
const backgroundOwners = new Set();
const foregroundSelected = new Map();
let epoch = 0;
let foregroundEpoch = 0;
let backgroundEpoch = 0;
const activeTimers = new Set();
const backgroundItems = new Map();

export function acquireSourceSnapshots(owner, lane) {
  if (!owner) return;
  owners.add(owner);
  if (lane === "foreground") foregroundOwners.add(owner);
  else if (lane === "background") backgroundOwners.add(owner);
}

export function selectSourceSnapshots(owner, item) {
  if (!owner) return;
  if (item) foregroundSelected.set(owner, item);
  else foregroundSelected.delete(owner);
}

export function releaseSourceSnapshots(owner, { lane, items, foregroundJob } = {}) {
  if (owner) {
    owners.delete(owner);
    foregroundOwners.delete(owner);
    backgroundOwners.delete(owner);
    foregroundSelected.delete(owner);
  }
  const itemList = [...(items ?? [])].filter(Boolean);
  const requestedKeys = new Set();
  for (const item of itemList) {
    requestedKeys.add(item.key);
    requestedKeys.add(sourceSnapshots.keyOf(item));
  }
  if (lane === "foreground") {
    if (foregroundOwners.size === 0) {
      foregroundEpoch++;
      sourceSnapshots.foreground = null;
      sourceSnapshots.selectedKey = null;
      for (const entry of [...activeTimers]) {
        if (entry.foreground) {
          entry.timer?.cancel?.();
          activeTimers.delete(entry);
        }
      }
    } else {
      const activeForegroundKeys = new Set();
      for (const fgItem of foregroundSelected.values()) {
        activeForegroundKeys.add(fgItem.key);
        activeForegroundKeys.add(sourceSnapshots.keyOf(fgItem));
      }
      const isActiveForeground = item => item && (activeForegroundKeys.has(item.key) || activeForegroundKeys.has(sourceSnapshots.keyOf(item)));
      const matchesRequested = item => item && (requestedKeys.has(item.key) || requestedKeys.has(sourceSnapshots.keyOf(item)));
      if (!isActiveForeground(sourceSnapshots.foreground?.item)
          && ((foregroundJob && sourceSnapshots.foreground === foregroundJob) || matchesRequested(sourceSnapshots.foreground?.item))) {
        sourceSnapshots.foreground = null;
      }
      const nextSelected = [...foregroundSelected.values()].at(-1);
      if (!nextSelected) sourceSnapshots.selectedKey = null;
      else if (sourceSnapshots.selectedKey && !activeForegroundKeys.has(sourceSnapshots.selectedKey)) {
        sourceSnapshots.selectedKey = sourceSnapshots.keyOf(nextSelected);
      }
      for (const entry of [...activeTimers]) {
        if (entry.foreground && !isActiveForeground(entry.job?.item)
            && ((foregroundJob && entry.job === foregroundJob) || matchesRequested(entry.job?.item))) {
          entry.timer?.cancel?.();
          activeTimers.delete(entry);
        }
      }
    }
  } else if (lane === "background") {
    if (backgroundOwners.size === 0) {
      backgroundEpoch++;
      sourceSnapshots.warmItems = [];
      sourceSnapshots.background = null;
      for (const entry of [...activeTimers]) {
        if (!entry.foreground) {
          entry.timer?.cancel?.();
          activeTimers.delete(entry);
        }
      }
      const protectedKeys = new Set();
      if (sourceSnapshots.selectedKey) protectedKeys.add(sourceSnapshots.selectedKey);
      for (const fgItem of foregroundSelected.values()) {
        protectedKeys.add(fgItem.key);
        protectedKeys.add(sourceSnapshots.keyOf(fgItem));
      }
      if (sourceSnapshots.foreground?.item) {
        protectedKeys.add(sourceSnapshots.foreground.item.key);
        protectedKeys.add(sourceSnapshots.keyOf(sourceSnapshots.foreground.item));
      }
      for (const item of backgroundItems.values()) {
        const resolvedKey = sourceSnapshots.keyOf(item);
        if (!protectedKeys.has(item.key) && !protectedKeys.has(resolvedKey)) {
          sourceSnapshots.stopWatch(item.key);
          sourceSnapshots.stopWatch(resolvedKey);
        }
      }
      backgroundItems.clear();
    }
  }
  const protectedWatches = new Set();
  if (backgroundOwners.size > 0) {
    for (const bgItem of backgroundItems.values()) {
      protectedWatches.add(bgItem.key);
      protectedWatches.add(sourceSnapshots.keyOf(bgItem));
    }
  }
  if (foregroundOwners.size > 0) {
    for (const fgItem of foregroundSelected.values()) {
      protectedWatches.add(fgItem.key);
      protectedWatches.add(sourceSnapshots.keyOf(fgItem));
    }
  }
  for (const item of itemList) {
    const resolvedKey = sourceSnapshots.keyOf(item);
    if (!protectedWatches.has(item.key) && !protectedWatches.has(resolvedKey)) {
      sourceSnapshots.stopWatch(item.key);
      sourceSnapshots.stopWatch(resolvedKey);
    }
  }
  if (owners.size > 0) return;
  epoch++;
  foregroundEpoch++;
  backgroundEpoch++;
  sourceSnapshots.foreground = null;
  sourceSnapshots.background = null;
  sourceSnapshots.selectedKey = null;
  for (const entry of [...activeTimers]) entry.timer?.cancel?.();
  activeTimers.clear();
  backgroundItems.clear();
  foregroundSelected.clear();
  for (const key of [...sourceSnapshots.watches.keys()]) sourceSnapshots.stopWatch(key);
}

export function sourcePlace(space, { folder, opened, scope, limit = GRAPH_PAGE, all = panes() }) {
  const place = location(folder, space, all);
  const cwd = opened ?? place.cwd;
  const item = { cwd, on: place.on, space: space?.id, scope, limit };
  return { ...item, key: sourceKey(item) };
}

function scopes(scope) {
  return { all: scope !== "current", remotes: scope !== "current", remoteOnly: scope === "remotes" };
}

// Don't invoke repository-defined clean/process programs just because a
// repository is in the sidebar. Where those filters affect status, preserve
// the foreground snapshot until the repository is selected again.
async function backgroundGit(git) {
  const found = await git(["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$"]);
  if (found.code !== 0 && found.code !== 1) throw new Error(gitError(found));
  const prefixes = new Set(found.stdout.split("\0").filter(key => /^filter\..+\.(clean|process)$/.test(key))
    .map(key => key.slice(0, key.lastIndexOf("."))));
  return [...prefixes].flatMap(prefix => ["-c", `${prefix}.clean=`, "-c", `${prefix}.process=`, "-c", `${prefix}.required=false`]);
}

async function usesWorkingFilter(git, files) {
  for (let i = 0; i < files.length; i += 100) {
    const part = files.slice(i, i + 100);
    const result = await git(["check-attr", "-z", "filter", "--", ...part.map(file => file.path)]);
    if (result.code !== 0) throw new Error(gitError(result));
    const values = result.stdout.split("\0");
    for (let j = 2; j < values.length; j += 3)
      if (values[j] !== "unspecified" && values[j] !== "unset" && values[j] !== "set") return true;
  }
  return false;
}

async function readSource(item, cx, { run, foreground, publishPartial }) {
  const myEpoch = epoch;
  const myLaneEpoch = foreground ? foregroundEpoch : backgroundEpoch;
  const stale = () => epoch !== myEpoch || (foreground ? foregroundEpoch !== myLaneEpoch : backgroundEpoch !== myLaneEpoch);
  const job = foreground ? sourceSnapshots.foreground : sourceSnapshots.background;
  const { on, scope, limit } = item;
  const reads = new InspectorReads(foreground ? 2 : 1);
  const command = (...args) => reads.run(() => run(...args));
  const physical = await resolveFolder(item.cwd, on, command);
  if (stale()) return null;
  const cwd = physical?.path ?? item.cwd;
  const top = await repositoryTop(command, cwd, on).catch(async error => {
    if (!stale() && await directoryMissing(item.cwd, on, command)) return null;
    throw error;
  });
  if (stale()) return null;
  if (!top) return { state: "error", error: MISSING_FOLDER, cwd, on, physical, watchRoots: [] };
  if (missingRepository(top)) return { state: "norepo", cwd, on, physical };
  if (top.code !== 0) throw new Error(gitError(top));
  const repositoryPath = top.stdout.trim();
  const repository = repositoryPath === cwd ? physical : await resolveFolder(repositoryPath, on, command);
  if (stale()) return null;
  const root = repository?.path ?? repositoryPath;
  const git = (args, flags = []) => command("git", [...READ, ...flags, ...args], { cwd: root, on });
  const flags = foreground ? [] : await backgroundGit(git);
  if (stale()) return null;
  const read = args => git(args, flags);
  let graph, working, late = false;
  const partial = () => {
    if (stale()) return;
    if (late && Boolean(graph) !== Boolean(working))
      publishPartial({ state: "loading", cwd, on, root, graph, working, partial: true });
  };
  const timer = foreground ? cx.timer.after(FIRST_LOAD_LIMIT, () => {
    if (stale()) return;
    late = true;
    partial();
  }) : null;
  const timerEntry = timer ? { timer, foreground, job } : null;
  if (timerEntry) activeTimers.add(timerEntry);
  try {
    const [history, changes] = await Promise.allSettled([
      readFolder(root, on, { ...scopes(scope), limit, status: false, tracking: true, git: read, top: { ...top, stdout: root } })
        .then(value => { graph = value; partial(); }),
      (async () => {
        const status = await readStatus(read);
        if (flags.length && await usesWorkingFilter(read, status.files)) return;
        const branch = await readBranchAndRepo(read);
        working = { ...status, ...branch, root, on };
        partial();
      })(),
    ]);
    if (stale()) return null;
    if (history.status === "rejected") throw history.reason;
    if (changes.status === "rejected") throw changes.reason;
    if (!working) return null;
    const common = on ? null : await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (stale()) return null;
    const watchRoots = common?.code === 0 && common.stdout.trim() !== `${root}/.git`
      ? [root, common.stdout.trim()] : [root];
    return { state: "ready", cwd, on, physical, repository, repositoryPath, root, graph, working, watchRoots };
  } finally {
    if (timerEntry) activeTimers.delete(timerEntry);
    timer?.cancel?.();
  }
}

export const sourceSnapshots = new InspectorSnapshots("source-control", SOURCE_REVISION, readSource, {
  keyOf(item, value) {
    if (value?.physical) rememberFolder(item.cwd, item.on, value.physical.path, value.physical.at);
    if (value?.repository) rememberFolder(value.repositoryPath, item.on, value.repository.path, value.repository.at);
    return sourceKey(item);
  },
  same(a, b) {
    if (a.state !== b.state || a.error !== b.error || a.root !== b.root || a.cwd !== b.cwd || a.on !== b.on
        || JSON.stringify(a.watchRoots) !== JSON.stringify(b.watchRoots)
        || JSON.stringify(a.working) !== JSON.stringify(b.working)) return false;
    const x = a.graph, y = b.graph;
    if (!x || !y) return x === y;
    // readFolder's signature includes the full decorated log, branches, remotes and tracking status.
    return x.head === y.head && x.current === y.current && x.hasMore === y.hasMore && x.limit === y.limit
      && x.signature === y.signature && (x.signature !== undefined || JSON.stringify(x.base ?? x.commits) === JSON.stringify(y.base ?? y.commits))
      && JSON.stringify([...(x.markers ?? [])]) === JSON.stringify([...(y.markers ?? [])]);
  },
});

export function warmSourceSnapshots(cx) {
  const scope = shared(SOURCE_SCOPE) ?? "all";
  const all = panes();
  const items = spaces().map(space => sourcePlace(space, { scope, all }));
  const live = new Set(items.map(item => sourceSnapshots.keyOf(item)));
  for (const [key, item] of backgroundItems) {
    if (!live.has(sourceSnapshots.keyOf(item))) backgroundItems.delete(key);
  }
  sourceSnapshots.update(items, cx);
  const bgItem = sourceSnapshots.background?.item;
  if (bgItem) backgroundItems.set(bgItem.key, bgItem);
  if (backgroundOwners.size > 0) {
    const knownBackgroundKeys = new Set();
    for (const item of backgroundItems.values()) {
      knownBackgroundKeys.add(item.key);
      knownBackgroundKeys.add(sourceSnapshots.keyOf(item));
    }
    for (const item of items) {
      if (!item.cwd || item.on) continue;
      const resolvedKey = sourceSnapshots.keyOf(item);
      if (!knownBackgroundKeys.has(item.key) && !knownBackgroundKeys.has(resolvedKey)) continue;
      const unit = sourceSnapshots.get(resolvedKey) ?? sourceSnapshots.get(item.key);
      if (unit && !unit.partial && !unit.on && unit.state !== "norepo" && unit.state !== "error"
          && !sourceSnapshots.watches.has(item.key) && !sourceSnapshots.watches.has(resolvedKey)) {
        sourceSnapshots.watch({ ...item, key: resolvedKey }, unit.watchRoots ?? [unit.root ?? item.cwd], cx);
      }
    }
  }
}
