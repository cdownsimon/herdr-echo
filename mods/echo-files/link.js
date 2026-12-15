import { exec, home, setShared, shared, spaces, window } from "herdr";
import { fileProbe } from "./files/probe.js";
import { openMethods } from "./actions/open.js";
import {
  absolutePosixPath, BINARY_EXT, isMediaPath, isValidPosixPath, LINE_SUFFIX,
  parentOf, parseFileOrEditorUri, splitPathLocation,
} from "./files/model.js";

export function linkCandidates(link, cwd, on, homeDir) {
  if (link?.kind === "file" && typeof link.path === "string" && link.path.length) {
    const path = absolutePosixPath(link.path, cwd, on, homeDir);
    return path ? [path] : [];
  }
  const raw = link?.kind === "url" ? link.url ?? link.raw : link?.raw;
  if (typeof raw !== "string" || /[\x00-\x1f]/.test(raw)) return [];
  let parts;
  if (link.kind === "url" || (link.kind === "file" && /^file:\/\//i.test(raw))) {
    const uri = parseFileOrEditorUri(raw);
    if (!uri || uri.schemeKind !== (link.kind === "url" ? "editor" : "file")) return [];
    parts = splitPathLocation(uri.path, LINE_SUFFIX);
  } else {
    if (link.kind !== "file" || /^[a-z][a-z\d+.-]*:/i.test(raw.replace(LINE_SUFFIX, ""))) return [];
    parts = splitPathLocation(raw);
  }
  const paths = parts.location ? [parts.literal, parts.base] : [parts.literal];
  return paths.map((p) => absolutePosixPath(p, cwd, on, homeDir)).filter(Boolean);
}

// Resolve candidate roots on the same machine and in the same probe as the file.
function probeScript(on) {
  return `${fileProbe(on)}
    root() { [ -n "$1" ] && cd -P "$1" 2>/dev/null && [ "$PWD" != / ] && printf '%s' "$PWD"; }
    folder=$(root "$1"); cwd=$(root "$2"); shift 2
    for candidate do
      probe_file "$candidate" || {
        [ "$?" -eq 2 ] && continue
        exit 1
      }
      printf '%s\\0%s\\0%s\\0' "$verified" "$folder" "$cwd"
      exit 0
    done
    exit 1`;
}

const PENDING_LINKS = "echo-files.pending-links";

// Terminal link handlers have no view timer. The Files background view resumes queued clicks.
export function resumeLinks(cx) {
  if (window()?.visible === false) return;
  const clicks = shared(PENDING_LINKS);
  if (!Array.isArray(clicks) || !clicks.length) return;
  setShared(PENDING_LINKS, []);
  cx.spawn(async () => { for (const click of clicks) await handleLink(click); });
}

export async function handleLink(click) {
  try {
    const { link, source } = click;
    const space = spaces().find(s => source?.space == null ? s.active : s.id === source.space);
    if (!space) return "pass";
    const on = source?.machine ?? null;
    const cwd = source?.cwd ?? null;
    const nativeOrRaw = typeof link?.path === "string" && link.path ? link.path : link?.raw;
    const homeDir = !on && link?.kind === "file" && nativeOrRaw?.startsWith("~/") ? home() : null;
    const candidates = linkCandidates(link, cwd, on, homeDir)
      .filter((p) => !BINARY_EXT.test(p) && !(on && isMediaPath(p)));
    if (!candidates.length) return "pass";
    if (window()?.visible === false) {
      const pending = shared(PENDING_LINKS);
      setShared(PENDING_LINKS, [...(Array.isArray(pending) ? pending : []), { link, source: { ...source, space: space.id } }]);
      return "handled";
    }
    const folder = (space.machine ?? null) === on ? space.folder : null;
    const rootArg = dir => isValidPosixPath(dir) && dir.startsWith("/") && dir !== "/" ? dir : "";
    const result = await exec("sh", ["-c", probeScript(on), "link-check", rootArg(folder), rootArg(cwd), ...candidates],
      { on, timeout: 3000 });
    if (result.code !== 0) return "pass";
    const [path, ...roots] = result.stdout.split("\0");
    if (!isValidPosixPath(path) || !path.startsWith("/") || BINARY_EXT.test(path)) return "pass";
    const parent = parentOf(path);
    const root = roots.find(dir => rootArg(dir) && path.startsWith(dir + "/")) ?? (rootArg(parent) ? parent : null);
    const viewer = openMethods.openFile({ path, root, on }, null, { standalone: true, space: space.id });
    return viewer ? "handled" : "pass";
  } catch {
    return "pass";
  }
}
