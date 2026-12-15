import { directoryMissing, MISSING_FOLDER, whenWindowVisible, windowVisible, visibleExec } from "../../hig-ui.js";
// The mod's Git state: following the repository, changing the index, history,
// commit and amend. The reads themselves are in git-reads.js.
import { spaces, panes, focused, watchFolder, shared, setShared } from "herdr";
import {
  readStatus,
  readBranchAndRepo,
  readCommitted,
  readRemoteHead,
  readBehind,
  readLog,
  readCommitFiles,
} from "./reads.js";

// Reads must not take optional index locks or start fsmonitor helpers.
const READ_ONLY = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.autoRefreshIndex=false",
];
const BULK_PATHS = 200; // Per command, to stay under the system's argument limit.
export const NOT_A_REPOSITORY = "Not a Git repository";
const WORKING_TREE_SNAPSHOTS = 12;

// The active terminal's folder, or the repository saved for our own diff tab,
// since a mod pane has no terminal folder.
function activeLocation() {
  const space = spaces().find((s) => s.active);
  const tab = space?.tabs?.find((t) => t.active)?.id;
  const inTab = panes().filter((p) => p.tab === tab);
  const candidates = inTab.filter((p) => p.cwd);
  if (!candidates.length) {
    const DIFF_MODS = ["echo-git", "better-changes"];
    const mod = inTab.find((p) => p.focused && DIFF_MODS.includes(p.mod))?.mod
      ?? inTab.find((p) => DIFF_MODS.includes(p.mod))?.mod;
    const source = mod ? (shared(`${mod}.diff-tabs`) ?? {})[space?.id]?.source : null;
    if (source) return source;
  }
  const focus = focused();
  const overlayFocus = focus?.pane === null && shared("layout") === "echo";
  return {
    cwd:
      candidates.find((p) => p.focused)?.cwd ??
      candidates[0]?.cwd ??
      (!overlayFocus && focus?.space === space?.id && focus?.tab === tab ? focus?.cwd : null) ??
      space?.folder,
    on: space?.machine ?? null,
  };
}

export const gitMethods = {
  // ── Repository ────────────────────────────────────────────────────────────

  location() {
    if (this.mode === "diff")
      return (
        (shared("echo-git.diff-tabs") ?? {})[this.diffSpace]?.source ??
        this.source ??
        activeLocation()
      );
    return this.sourceOverride?.() ?? this.source ?? activeLocation();
  },

  // Both folder and machine: the same path on two machines is two repositories.
  contextKey() {
    return JSON.stringify(this.location());
  },

  git(args, root = this.root, on = this.on) {
    return visibleExec("git", [...READ_ONLY, ...args], { cwd: root, on });
  },

  // A slow read may finish after the person moved to another repository.
  isCurrent(context) {
    return context === this.contextKey();
  },

  diffVisible(initial = false) {
    if (!windowVisible()) return false;
    if (this.mode !== "diff") return true;
    const space = spaces().find(s => s.active);
    if (this.diffSpace && space?.id !== this.diffSpace) return false;
    const active = space?.tabs?.find(t => t.active);
    const entry = shared("echo-git.diff-tabs")?.[this.diffSpace];
    // A restored pane may render before its registry has a tab ID.
    const tab = this.ownerTab ?? entry?.tab;
    if (tab) return tab === active?.id;
    if (initial && !entry?.before) return true;
    return Boolean(active && !entry?.before?.includes(active.id)
      && panes().some(p => p.tab === active.id && p.mod === "echo-git"));
  },

  refresh(cx, initial = false) {
    if (this.isClosed) return;
    if (this.refreshInspector) { this.refreshInspector(cx); return; }
    if (!this.diffVisible(initial)) { this.stale = true; return; }
    if (this.stale && this.loading) this.queued = true;
    this.stale = false;
    const location = this.location();
    const { cwd, on } = location;
    const context = JSON.stringify(location);
    if (context !== this.context) {
      this.startNewContext(context);
      this.readTicket = null;
      this.loading = false;
      cx.notify();
    }
    if (!cwd || this.loading || this.busy) return;
    // This read covers events already inside the debounce window.
    this.watchTimer?.cancel?.();
    this.watchTimer = null;

    const ticket = this.readTicket = {};
    const current = () => !this.isClosed && this.readTicket === ticket && this.isCurrent(context);
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.readRepository(cwd, on, current, cx);
      } catch (error) {
        const missing = current() && await directoryMissing(cwd, on, visibleExec);
        if (current()) {
          if (missing) this.clearRepository();
          this.error = missing ? MISSING_FOLDER : error.message;
        }
      } finally {
        if (!this.isClosed && this.readTicket === ticket) {
          this.loading = false;
          if (this.queued) {
            this.queued = false;
            this.refresh(cx);
          }
          cx.notify();
        }
      }
    });
  },

  // The embedded inspector can draw the last working tree while it revalidates.
  // Only data is retained. Watches, inputs and writes still belong to the live context.
  startNewContext(context, resetInput = true) {
    if (this.embedded && this.context && this.root && !this.error) {
      const { root, on, allFiles, hasHead, branch, repo, closed, rowPages } = this;
      this.workingTrees ??= new Map();
      this.workingTrees.delete(this.context);
      this.workingTrees.set(this.context, { root, on, files: allFiles, hasHead, branch, repo, closed, rowPages });
      if (this.workingTrees.size > WORKING_TREE_SNAPSHOTS)
        this.workingTrees.delete(this.workingTrees.keys().next().value);
    }
    this.context = context;
    this.clearRepository();
    const kept = this.workingTrees?.get(context);
    if (kept) {
      this.storeStatus(kept.root, kept.on, kept);
      const { branch, repo, closed, rowPages } = kept;
      Object.assign(this, { branch, repo, closed, rowPages });
    }
    if (this.input) {
      this.message = "";
      if (resetInput) this.input.set_value("");
    }
  },

  // Select cached data during render. Cancel the outgoing watch and reset the
  // retained editor between frames, where calling the host is safe.
  selectEmbeddedContext(context, cx) {
    if (context === this.context) return;
    const watch = this.watched?.pending;
    if (watch) (this.retiredWatches ??= new Set()).add(watch);
    this.watched = null;
    this.startNewContext(context, false);
    this.readTicket = null;
    this.loading = false;
    const change = this.contextChange = {};
    this.contextTimer?.cancel?.();
    this.contextTimer = cx.timer.after(0, (cx) => {
      this.contextTimer = null;
      if (this.isClosed) return;
      for (const retired of this.retiredWatches ?? []) retired?.cancel?.();
      this.retiredWatches?.clear?.();
      if (this.contextChange !== change || this.context !== context || !this.isCurrent(context)) return;
      this.input?.set_value("");
      this.refresh(cx);
    });
  },

  clearRepository() {
    this.root = null;
    this.on = null;
    this.branch = this.repo = null;
    this.total = this.stagedCount = 0;
    this.allFiles = [];
    this.hasHead = this.conflicts = false;
    this.conflictPaths = [];
    this.files = [];
    this.rowPages = {};
    this.actionHover = null;
    for (const f of this.actionFades?.values?.() ?? []) f?.clear?.();
    this.actionFades?.clear?.();
    this.committed = null;
    this.path = null;
    this.rows = [];
    this.pairedRows = [];
    this.diffLoading = false;
    this.closed = new Set();
    this.diffToken++;
    this.selection = null;
    this.error = null;
    this.note = null;
    this.commitShake?.close();
    this.watchTimer?.cancel?.();
    this.watchTimer = null;
    this.queued = false;
    this.watched?.pending?.cancel?.();
    this.watched = null;
    this.busy = false;
    this.operation = null;
    this.indexToken = (this.indexToken ?? 0) + 1;
    this.commitOpToken = (this.commitOpToken ?? 0) + 1;
    this.resetCommits();
    if (this.input) {
      this.commitMode = "commit";
      this.commitMenuOpen = false;
      this.amendToken++;
      this.amendLoading = false;
      this.amendHead = null;
      this.amendLoaded = null;
    }
  },

  async readRepository(cwd, on, current, cx) {
    // Only this probe classifies stderr; leave the user's Git and hooks in their own locale.
    const top = await visibleExec("env", ["LC_ALL=C", "LANGUAGE=C", "git", ...READ_ONLY, "rev-parse", "--show-toplevel"], { cwd, on });
    if (!current()) return;
    if (top.code !== 0) {
      if (this.root) this.clearRepository();
      const reason = top.stderr?.trim();
      this.error = !reason || /not a git repository/i.test(reason) ? NOT_A_REPOSITORY : reason;
      return;
    }

    const root = top.stdout.trim();
    const git = (args) => this.git(args, root, on);
    const status = await readStatus(git);
    if (!current()) return;
    this.storeStatus(root, on, status);
    this.watch(root, cx);

    if (this.mode === "sidebar") {
      await this.readSidebarState(git, current, cx);
    } else {
      this.syncSelection(cx);
      if (this.path && !this.diffLoading) this.loadDiff(cx);
    }
  },

  storeStatus(root, on, { files, hasHead }) {
    this.root = root;
    this.on = on;
    this.hasHead = hasHead;
    this.total = files.length;
    this.allFiles = files;
    this.files = files.slice(0, this.settings.limits.files);
    this.stagedCount = files.filter((f) => f.staged).length;
    this.conflictPaths = files.filter((f) => f.conflict).map((f) => f.path);
    this.conflicts = this.conflictPaths.length > 0;
    this.error = null;
  },

  async readSidebarState(git, current, cx) {
    const committed = await readCommitted(git, this.committed, this.settings.limits.files);
    const { branch, repo } = await readBranchAndRepo(git);
    if (!current()) return;
    this.committed = committed;
    this.branch = branch;
    this.repo = repo;
    if (this.tab === "commit") this.loadCommits(cx);
  },

  // Remote repositories rely on the poll: watchFolder is local only.
  watch(root, cx) {
    if (this.isClosed || this.on || this.watched?.root === root) return;
    this.watchTimer?.cancel?.();
    this.watchTimer = null;
    this.watched?.pending?.cancel?.();
    const watch = this.watched = { root };
    cx.spawn(async (cx) => {
      try {
        while (!this.isClosed && this.watched === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (!paths.length || this.isClosed || this.watched !== watch) break;
          if (this.mode !== "diff") this.refresh(cx);
          else if (!this.diffVisible()) this.stale = true;
          else if (this.loading) this.queued = true;
          else if (!this.watchTimer) this.watchTimer = cx.timer.after(750, c => {
            this.watchTimer = null;
            if (this.isClosed || this.watched !== watch) return;
            if (this.loading) this.queued = true;
            else this.refresh(c);
          });
        }
      } catch { /* The periodic refresh remains available. */ }
      finally {
        if (this.watched === watch) this.watched = null;
      }
    });
  },

  // ── Stage and unstage ─────────────────────────────────────────────────────

  // Never touches working files. Before the first commit there is no HEAD to
  // reset to. Literal pathspecs keep names such as [a].txt from being patterns.
  // With no path, it acts on the whole repository, including files past the list
  // limit, but never on a conflict: staging one would mark it resolved with its
  // markers still in, and unstaging would throw away Git's record of the conflict.
  indexArgs(action, path) {
    const literal = ["--literal-pathspecs"];
    if (action === "stage") return [...literal, "add", "--", path];
    if (this.hasHead) return [...literal, "reset", "-q", "HEAD", "--", path];
    return [...literal, "rm", "--cached", "-r", "-f", "--", path];
  },

  // The commands for Stage all or Unstage all. Git's exclude pathspecs don't stop
  // `add -A` from resolving a conflict, so during a merge they name each file.
  bulkIndexCommands(action) {
    const stage = action === "stage";
    if (!this.conflicts) {
      if (stage) return [["add", "-A"]];
      if (this.hasHead) return [["--literal-pathspecs", "reset", "-q", "HEAD", "--", "."]];
      return [["--literal-pathspecs", "rm", "--cached", "-r", "-f", "--", "."]];
    }
    const wanted = this.allFiles.filter((f) => !f.conflict && (stage ? f.unstaged : f.staged));
    const commands = [];
    for (let i = 0; i < wanted.length; i += BULK_PATHS) {
      const paths = wanted.slice(i, i + BULK_PATHS).map((f) => f.path);
      commands.push(
        stage
          ? ["--literal-pathspecs", "add", "--", ...paths]
          : ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...paths],
      );
    }
    return commands;
  },

  indexAction(action, path, cx) {
    if (this.isClosed || !this.root || this.busy || this.contextKey() !== this.context) return;
    const expectedConflicts = this.conflictPaths ?? [];
    const commands = path ? [this.indexArgs(action, path)] : this.bulkIndexCommands(action);
    const { root, on, context } = this;
    const token = (this.indexToken = (this.indexToken ?? 0) + 1);
    const current = () => !this.isClosed && this.indexToken === token && this.isCurrent(context);
    this.busy = true;
    this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const checkConflicts = async () => {
          const result = await this.git(["diff", "--name-only", "--diff-filter=U", "-z", "--"], root, on);
          if (result.code !== 0) throw Error("Cannot verify unresolved conflicts. Refresh and try again.");
          const live = new Set(result.stdout.split("\0").filter(Boolean));
          if (live.has(path) || live.size !== expectedConflicts.length || expectedConflicts.some(p => !live.has(p)))
            throw Error("Unresolved conflicts changed or include this file. Review the refreshed list and try again.");
        };
        await checkConflicts();
        for (const args of commands) {
          while (!windowVisible()) await whenWindowVisible(checkConflicts);
          if (this.isClosed || this.indexToken !== token) return;
          const result = await this.git(args, root, on);
          if (!current()) return;
          if (result.code !== 0) throw Error((result.stderr || result.stdout).trim());
        }
        if (current()) {
          this.reload = Date.now();
          setShared("echo-git.reload", { root, on: on ?? null, at: this.reload });
        }
      } catch (error) {
        if (current())
          this.note = `${action === "stage" ? "Stage" : "Unstage"} failed: ${error.message}`;
      } finally {
        if (this.indexToken === token) this.busy = false;
        if (current()) {
          this.refresh(cx);
          cx.notify();
        }
      }
    });
  },

  // ── History ───────────────────────────────────────────────────────────────

  resetCommits() {
    this.commits = [];
    for (const handle of this.commitFocus?.values?.() ?? []) handle?.release?.();
    this.commitFocus?.clear?.();
    this.remoteHead = null;
    this.behind = 0;
    this.commitsDone = false;
    this.commitsLoading = false;
    this.commitsError = null;
    this.selectedCommit = null;
    this.commitFiles = [];
    this.commitFilesLoading = false;
    this.commitFilesError = null;
    this.commitsToken = (this.commitsToken ?? 0) + 1;
    this.commitToken = (this.commitToken ?? 0) + 1;
  },

  // `more` appends the next page; otherwise this reloads the pages already shown.
  loadCommits(cx, more = false) {
    if (this.isClosed || this.commitsLoading || !this.root) return;
    if (!this.hasHead) {
      this.commitsDone = true;
      return;
    }
    const context = this.context;
    const token = ++this.commitsToken;
    const isStale = () => this.isClosed || token !== this.commitsToken || !this.isCurrent(context);
    const pageSize = this.settings.limits.commits_per_page;
    const count = more ? pageSize : Math.max(pageSize, this.commits.length);
    const skip = more ? this.commits.length : 0;
    const git = (args) => this.git(args);

    this.commitsLoading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const page = await readLog(git, count, skip);
        if (isStale()) return;
        if (!more) {
          const behind = await readBehind(git, this.committed);
          const remoteHead = await readRemoteHead(git, this.committed);
          if (isStale()) return;
          this.behind = behind;
          this.remoteHead = remoteHead;
        }
        this.commits = more ? [...this.commits, ...page] : page;
        if (this.commitFocus && typeof cx.focus_handle === "function") {
          const keep = new Set(this.commits.map((c) => c.hash));
          for (const [hash, handle] of this.commitFocus) {
            if (!keep.has(hash)) {
              handle?.release?.();
              this.commitFocus.delete(hash);
            }
          }
          for (const commit of this.commits) {
            if (!this.commitFocus.has(commit.hash)) this.commitFocus.set(commit.hash, cx.focus_handle());
          }
        }
        this.commitsDone = page.length < count;
        this.commitsError = null;
      } catch (error) {
        if (!this.isClosed && token === this.commitsToken) this.commitsError = error.message;
      } finally {
        if (!this.isClosed && token === this.commitsToken) {
          this.commitsLoading = false;
          cx.notify();
        }
      }
    });
  },

  // ── Commit and amend ──────────────────────────────────────────────────────

  setCommitMode(mode, cx) {
    if (
      this.isClosed ||
      !this.input ||
      !this.root ||
      this.busy ||
      this.contextKey() !== this.context ||
      (mode === "amend" && !this.hasHead)
    )
      return;
    // Leaving Amend takes back the message it loaded, unless it was edited.
    if (mode === "commit" && this.amendLoaded && this.message === this.amendLoaded) {
      this.message = "";
      this.input.set_value("");
    }
    this.amendLoaded = null;
    this.commitMode = mode;
    this.commitMenuOpen = false;
    this.note = null;
    this.amendHead = null;
    const token = ++this.amendToken;
    this.amendLoading = mode === "amend";
    cx.notify();
    if (mode !== "amend") return;
    const { context, root, on } = this;
    const revision = this.messageRevision;
    cx.spawn(async (cx) => {
      try {
        const result = await this.git(["log", "-1", "--format=%H%x00%B"], root, on);
        if (this.isClosed || token !== this.amendToken || !this.isCurrent(context)) return;
        if (result.code !== 0) throw Error((result.stderr || result.stdout).trim());
        const separator = result.stdout.indexOf("\0");
        const head = result.stdout.slice(0, separator);
        if (separator < 0 || !/^[0-9a-f]{40,64}$/i.test(head))
          throw Error("Cannot read the latest commit.");
        this.amendHead = head;
        // Never replace a draft, or one edited while this read was running.
        if (!this.message.trim() && this.messageRevision === revision) {
          this.message = result.stdout.slice(separator + 1).trimEnd();
          this.input.set_value(this.message);
          this.amendLoaded = this.message;
        }
      } catch (error) {
        if (!this.isClosed && token === this.amendToken && this.isCurrent(context))
          this.note = `Cannot prepare amend: ${error.message}`;
      } finally {
        if (!this.isClosed && token === this.amendToken) {
          this.amendLoading = false;
          cx.notify();
        }
      }
    });
  },

  commitReady() {
    return Boolean(
      this.input && this.root && !this.busy && !this.loading && !this.conflicts &&
      this.contextKey() === this.context &&
      (this.commitMode !== "amend" || (this.hasHead && this.amendHead && !this.amendLoading)),
    );
  },

  commitProblem() {
    if (!this.message.trim()) return "Enter a commit message.";
    if (this.commitMode !== "amend" && !this.stagedCount) return "Stage changes before committing.";
    return null;
  },

  canCommit() {
    return this.commitReady() && !this.commitProblem();
  },

  // Both use the index as it is, never `-a`. A failure keeps the draft, and a
  // success keeps anything typed while it ran.
  commit(cx) {
    if (this.isClosed || !this.commitReady()) return;
    const problem = this.commitProblem();
    if (problem) {
      this.note = problem;
      this.commitShake?.trigger(cx);
      cx.notify();
      return;
    }
    const { root, on, context } = this;
    const draft = this.message;
    const amend = this.commitMode === "amend";
    const expected = this.amendHead;
    const token = (this.commitOpToken = (this.commitOpToken ?? 0) + 1);
    const current = () => !this.isClosed && this.commitOpToken === token && this.isCurrent(context);
    this.busy = true;
    this.operation = amend ? "amend" : "commit";
    this.commitMenuOpen = false;
    this.note = null;
    this.commitShake?.close();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        do {
          if (!windowVisible()) await whenWindowVisible(() => {});
          if (!current()) return;
          if (!amend) break;
          // Another tool may have moved HEAD since Amend was chosen.
          const head = await this.git(["rev-parse", "--verify", "HEAD"], root, on);
          if (!current()) return;
          if (head.code !== 0 || head.stdout.trim() !== expected)
            throw Error("The latest commit changed. Choose Amend again before retrying.");
        } while (!windowVisible());
        const result = await this.git(
          ["commit", ...(amend ? ["--amend"] : []), "-m", draft.trim()],
          root,
          on,
        );
        if (!current()) return;
        if (result.code !== 0) throw Error((result.stderr || result.stdout).trim());
        this.reload = Date.now();
        setShared("echo-git.reload", { root, on: on ?? null, at: this.reload });
        if (current()) {
          if (this.message === draft) {
            this.message = "";
            this.input.set_value("");
          }
          this.commitMode = "commit";
          this.amendHead = null;
        }
      } catch (error) {
        if (current()) {
          this.note = `${amend ? "Amend" : "Commit"} failed: ${error.message}`;
          this.commitShake?.trigger(cx);
        }
      } finally {
        if (this.commitOpToken === token) {
          this.busy = false;
          this.operation = null;
        }
        if (current()) {
          this.refresh(cx);
          cx.notify();
        }
      }
    });
  },

  openCommit(commit, cx) {
    if (this.isClosed) return;
    const context = this.context;
    const token = ++this.commitToken;
    this.selectedCommit = commit;
    if (this.rowPages) delete this.rowPages.commit;
    this.commitFiles = [];
    this.commitFilesError = null;
    this.commitFilesLoading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const files = await readCommitFiles((args) => this.git(args), commit.hash);
        if (this.isClosed || token !== this.commitToken || !this.isCurrent(context)) return;
        this.commitFiles = files;
      } catch (error) {
        if (!this.isClosed && token === this.commitToken) this.commitFilesError = error.message;
      } finally {
        if (!this.isClosed && token === this.commitToken) {
          this.commitFilesLoading = false;
          cx.notify();
        }
      }
    });
  },
};
