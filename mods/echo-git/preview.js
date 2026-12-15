import { panes, run, shared, spaces, setShared } from "herdr";

export const sourceControlMod = "echo-git";
export const diffRegistry = sourceControlMod + ".diff-tabs";
const OPEN_TIMEOUT = 1500;

export function diffTab(space, entry = shared(diffRegistry)?.[space?.id]) {
  if (!entry?.tab || !entry.pane || !space?.tabs.some(tab => tab.id === entry.tab)) return null;
  return panes().some(pane => pane.tab === entry.tab && pane.mod === sourceControlMod
    && entry.pane === pane.pane) ? entry.tab : null;
}

export function openDiff(space, source, selection) {
  const entries = shared(diffRegistry) ?? {};
  const old = entries[space.id];
  const tab = diffTab(space, old);
  const now = Date.now();
  const pending = !tab && typeof old?.pending === "number" && old.pending <= now && old.pending > now - OPEN_TIMEOUT;
  const name = selection.path.split("/").pop();
  setShared(sourceControlMod + ".selection", selection);
  setShared(diffRegistry, {
    ...entries, [space.id]: {
      source, selection, tab, pane: tab ? old.pane : null,
      pending: tab ? null : pending ? old.pending : now,
      before: tab ? null : pending ? old.before : space.tabs.map(item => item.id),
    },
  });
  if (tab) {
    const tabPanes = panes().filter(p => p.tab === tab);
    if (tabPanes.length === 1) {
      run("tab.rename", { id: tab, name });
      run("tab.select", { id: tab });
    } else {
      const zoomedSibling = tabPanes.find(p => p.zoomed && p.pane !== old.pane);
      if (zoomedSibling) run("pane.zoom", { pane: zoomedSibling.pane });
      run("tab.select", { id: tab });
      run("pane.focus", { pane: old.pane });
    }
  } else if (!pending) {
    run("tab.new", {
      space: space.id, name, mod: sourceControlMod,
      props: { mode: "diff", space: space.id, source, selection },
    });
  }
}

// Only a rendered diff view can bind a new preview. Looking for an arbitrary
// pane of this mod would also find standalone Source Control panes.
export function bindDiffTab(spaceId) {
  const space = spaces().find(s => s.id === spaceId && s.active);
  const active = space?.tabs.find(tab => tab.active);
  const tabPanes = active ? panes().filter(pane => pane.tab === active.id) : [];
  const matching = tabPanes.filter(pane => pane.mod === sourceControlMod);
  const entries = shared(diffRegistry) ?? {}, entry = entries[spaceId];
  if (!entry || matching.length !== 1 || !entry.before || entry.before.includes(active.id) || diffTab(space, entry)) return;
  const pane = matching[0].pane;
  if (!pane) return;
  setShared(diffRegistry, { ...entries, [spaceId]: { ...entry, tab: active.id, pane, pending: null } });
  const name = entry.selection?.path?.split("/").pop();
  if (tabPanes.length === 1 && name && active.name !== name) run("tab.rename", { id: active.id, name });
}
