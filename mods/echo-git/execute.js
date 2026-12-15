// Action execution is separate from the UI so context checks can be tested
// against disposable repositories. exec has Herdr's (program, argv, options) shape.
import { READ, commandsFor, gitError, missingRepository, repositoryTop } from "./git.js";
import { parseRepoStatus, REPO_STATUS } from "./repos.js";

export async function executeAction(action, values, ctx, exec) {
  const git = (args) => exec("git", args, { cwd: ctx.root, on: ctx.on });
  const commands = commandsFor(action, values, ctx);
  const stale = await verifyAction(action, values, ctx, exec);
  if (stale) return stale;
  // Git has no transaction spanning these commands and other terminals. This
  // preflight detects an already changed context; it cannot lock out future edits.
  for (const args of commands) {
    const result = await git(args);
    if (result.code !== 0) return { ok: false, message: gitError(result) };
  }
  if (action.type === "sync") return syncWithUpstream(git, action, ctx);
  return { ok: true };
}

export async function verifyAction(action, values, ctx, exec) {
  const git = args => exec("git", args, { cwd: ctx.root, on: ctx.on });
  // A dialog/menu describes this snapshot, not whatever HEAD happens to be
  // when the user confirms it. Fetch does not operate on the current branch.
  if (action.type === "init") {
    const probe = await repositoryTop(exec, ctx.root, ctx.on);
    if (!missingRepository(probe)) return probe.code === 0
      ? { ok: false, stale: true, message: "This folder is already in a Git repository. Refresh Source Control to see it." }
      : { ok: false, message: gitError(probe) };
  } else if (action.type !== "fetch") {
    const head = await git([...READ, "rev-parse", "--verify", "-q", "HEAD"]);
    const branch = await git([...READ, "symbolic-ref", "-q", "--short", "HEAD"]);
    // Exit 1 means unborn HEAD or detached HEAD, respectively. Other failures
    // are not empty states and must not authorize a mutation.
    if (![0, 1].includes(head.code) || ![0, 1].includes(branch.code)) {
      return { ok: false, message: "Cannot verify the repository state. Close this action and refresh the graph." };
    }
    const actualHead = head.code === 0 ? head.stdout.trim() : null;
    const actualBranch = branch.code === 0 ? branch.stdout.trim() : null;
    if (actualHead !== ctx.head || actualBranch !== ctx.current) {
      return { ok: false, stale: true, message: "The repository's branch or HEAD changed. Close this action, refresh the graph, and review it again." };
    }
  }
  // Staging everything would mark unresolved conflicts resolved and commit their markers.
  if (action.type === "commit" && values.all) {
    const unmerged = await git([...READ, "ls-files", "--unmerged"]);
    if (unmerged.code !== 0 || unmerged.stdout.trim()) {
      return { ok: false, message: "There are unresolved merge conflicts. Resolve them first, or untick \"Stage every change\" to let git decide." };
    }
  }
  return null;
}

async function syncWithUpstream(git, action, ctx) {
  const read = await git(REPO_STATUS);
  if (read.code !== 0) return { ok: false, message: gitError(read) };
  const state = parseRepoStatus(read.stdout);
  if (state.branch !== ctx.current || state.head !== ctx.head || state.upstream !== action.upstream || state.gone)
    return { ok: false, message: "The branch or its upstream changed. Refresh Source Control and try again." };
  if (!state.ahead && !state.behind) return { ok: true };
  const [remote, merge] = await Promise.all([
    git([...READ, "config", "--get", `branch.${ctx.current}.remote`]),
    git([...READ, "config", "--get", `branch.${ctx.current}.merge`]),
  ]);
  const name = remote.stdout.trim(), ref = merge.stdout.trim();
  if (remote.code !== 0 || merge.code !== 0 || !ctx.remotes.includes(name)
    || !ref.startsWith("refs/heads/") || /[\s:*]/.test(ref)
    || action.upstream !== `${name}/${ref.slice("refs/heads/".length)}`)
    return { ok: false, message: "Cannot identify the tracked remote branch." };
  if (state.behind) {
    const [pull] = commandsFor({ type: "pull" });
    const result = await git([...pull, "--", name, ref]);
    if (result.code !== 0) return { ok: false, message: gitError(result) };
  }
  if (state.ahead) {
    const result = await git(["push", "--", name, `refs/heads/${ctx.current}:${ref}`]);
    if (result.code !== 0) return { ok: false, message: gitError(result) };
  }
  return { ok: true };
}
