// Handing a file to an agent: one running, a sub-agent under it, or a new one. The file's
// path goes, not its text: the agent reads it, and sees it as it is by then.
import { agents, run, shared, setShared, spaces } from "herdr";
import { visibleHc, focusMainPane, notifyTerminalFolder, terminalFolder } from "../hig-ui.js";
import { agentCacheKey } from "./outside.js";

const NEW_AGENT = "new:";
const SPAWN = "spawn:";
const COMPOSE = "echo-files.compose";
const NOTICE_MS = 5000;

export const agentName = (agent) => agent?.tab_name || agent?.title || agent?.address || "agent";
const availableAgents = on => shared(agentCacheKey(on))
  ?? (shared("echo-new-menu.agents")?.[on ?? ""] ?? []).filter(agent => agent.installed);

export const agentMethods = {
  spaceAgents(space) {
    return agents().filter((a) => a.space === space);
  },

  newAgentChoices(on = this.on) {
    return availableAgents(on).map((a) => ({
      address: `${NEW_AGENT}${a.key}`,
      isNew: true,
      run: a.run,
      displayName: a.name,
      program: { key: a.key, name: a.name, icon: a.icon, tint: a.tint, agent: true },
      tab_name: `new ${a.name}`,
    }));
  },

  // A sub-agent has to be the parent's own kind, so an agent we can't match has none.
  spawnRun(parent, on = this.on) {
    return availableAgents(on).find((a) => a.key === parent.program?.key)?.run ?? null;
  },

  // Who a choice means. Its address carries the choice, through the box and on to Send.
  agentAt(address, on = this.on) {
    if (address?.startsWith(SPAWN)) {
      const parent = agents().find((a) => a.address === address.slice(SPAWN.length));
      const command = parent && this.spawnRun(parent, on);
      return command
        ? {
            ...parent,
            address,
            parentAddress: parent.address,
            spawn: true,
            run: command,
            parentName: agentName(parent),
            tab_name: `${agentName(parent)} (spawn)`,
          }
        : null;
    }
    return (
      agents().find((a) => a.address === address) ??
      this.newAgentChoices(on).find((a) => a.address === address) ??
      null
    );
  },

  // The menu is its own copy of this mod and closes at once, so it leaves the question here
  // for the sidebar to ask.
  askForPrompt(target, address, space = this.menuSpace ?? null) {
    setShared(COMPOSE, { at: Date.now(), target, address, space });
  },

  syncCompose(cx) {
    if (this.isClosed || this.treeClosed) return;
    const asked = shared(COMPOSE);
    if (!asked || asked.at === this.composeSeen) return;
    this.composeSeen = asked.at;
    setShared(COMPOSE, null);
    const activeSpace = this.place?.space ?? this.location?.()?.space ?? null;
    if (asked.space && activeSpace && asked.space !== activeSpace) return;
    if (!asked.space && asked.target?.root && this.root && asked.target.root !== this.root) return;
    this.composer = { ...asked, space: asked.space ?? activeSpace };
    this.editor.set_value("");
    this.editor.focus();
    cx.notify();
  },

  say(text, cx) {
    if (this.isClosed) return;
    this.noticeTimer?.cancel?.();
    this.notice = text;
    const timer = (this.noticeTimer = cx.timer.after(NOTICE_MS, (nextCx) => {
      if (this.noticeTimer === timer) this.noticeTimer = null;
      if (this.isClosed) return;
      if (this.notice === text) this.notice = null;
      nextCx.notify();
    }));
  },

  clearComposer() {
    this.composer = null;
    if (this.composeSeen != null && shared(COMPOSE)?.at === this.composeSeen) setShared(COMPOSE, null);
  },

  closeComposer(cx) {
    if (this.isClosed || this.treeClosed || !this.composer) return;
    this.clearComposer();
    focusMainPane();
    cx.notify();
  },

  // What `hc` is asked to do. No shell sees the message, which can hold anything typed.
  hcArgs(agent, message, target) {
    if (!agent.spawn) return ["send", agent.address, message];
    return [
      "run",
      "--bg",
      "--json",
      "--parent",
      agent.parentAddress,
      ...(target.on ? ["--on", target.on] : []),
      "--cwd",
      target.root,
      ...agent.run,
      message.startsWith("-") ? ` ${message}` : message,
    ];
  },

  sendToAgent(cx) {
    if (this.isClosed || this.treeClosed) return;
    const composer = this.composer;
    if (!composer || composer.sending) return;
    const { target, address } = composer;
    const prompt = this.editor.value().trim();
    const agent = this.agentAt(address, target.on ?? null);
    if (!agent || !prompt) return;
    const message = `${prompt}\n\n${target.dir ? "Folder" : "File"}: ${target.path}`;
    composer.sending = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const on = target.on ?? null;
        const space = spaces().find(s => composer.space ? s.id === composer.space : s.active);
        const selected = agent.isNew || agent.spawn ? await terminalFolder(space, target.root, on) : null;
        if (this.isClosed || this.composer !== composer) return;
        if (agent.isNew) {
          if (!space || (space.machine ?? null) !== on || !spaces().some(s => s.id === space.id)) return;
          run("tab.new", { space: space.id, folder: selected.folder, argv: agent.run, task: message });
          notifyTerminalFolder(selected);
          this.say(`Started ${agentName(agent)} in a new tab.`, cx);
          this.closeComposer(cx);
          return;
        }
        const result = await visibleHc(this.hcArgs(agent, message, selected ? { ...target, root: selected.folder } : target));
        if (this.isClosed || this.composer !== composer) return;
        if (result.code !== 0) throw new Error(result.stderr || "Agent delivery failed.");
        if (selected) notifyTerminalFolder(selected);
        this.say(
          agent.spawn
            ? `Started a sub-agent under ${agent.parentName}.`
            : `Sent to ${agentName(agent)}.`,
          cx,
        );
        this.clearComposer();
        if (this.composerFocused || this.composerFocus?.is_focused?.()) focusMainPane();
      } catch (e) {
        if (this.composer === composer) this.error = e.message;
      } finally {
        composer.sending = false;
        if (!this.isClosed) cx.notify();
      }
    });
  },
};
