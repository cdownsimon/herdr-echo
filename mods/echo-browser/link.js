// ⌘-clicked web links in a terminal. Local addresses open as a page in that terminal's
// space and bring its Browser tab forward; everything else goes to Herdr's usual opener.
// mod.json's `settings.links` picks "local" (the default), "all" or "off".
import { appHome, readTextFile, run, setShared, shared, spaces } from "herdr";
import { PAGES, linkScope, openUrl, opensHere } from "./pages.js";

export async function handleLink(click) {
  const { link, source } = click ?? {};
  // A remote terminal's localhost is that machine, not this Mac where pages load.
  if (link?.kind !== "url" || source?.machine) return "pass";
  if (!opensHere(link.url, await linkScope(readTextFile, appHome()))) return "pass";
  const space = spaces().find(s => (source?.space == null ? s.active : s.id === source.space));
  if (!space || space.machine) return "pass";
  setShared(PAGES, openUrl(shared(PAGES) ?? null, space.id, link.url));
  if (!space.active) run("space.select", { id: space.id });
  run("echo-chrome.open-browser-tab");
  return "handled";
}
