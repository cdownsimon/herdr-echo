import { appHome, exec, shared, setShared } from "herdr";
import { windowVisible } from "../hig-ui.js";

// Only immutable read results can be shared. Image and PDF assets belong to the viewer that releases them.
const pending = new Map();

export function viewerRead(owner, file, kind, read) {
  const key = JSON.stringify([file.on ?? null, file.root ?? null, file.path, kind]);
  let job = pending.get(key);
  // A second request from the same viewer supersedes its previous generation.
  if (!job || job.owners.has(owner)) {
    job = { owners: new Set(), promise: read().finally(() => {
      if (pending.get(key) === job) pending.delete(key);
    }) };
    pending.set(key, job);
  }
  job.owners.add(owner);
  return job.promise;
}

// A hidden viewer may close before it gets another render. Leave only the
// owned cache name for the Files worker, never a command or an arbitrary path.
const RETIRED = "echo-files.retired-previews";
const SESSION_NAME = /^(?:pdf|rich|media)-view-[A-Za-z0-9_-]{8,32}$/;
export const REMOTE_STAGE_DIR_RE = /^remote-stage-[A-Za-z0-9_-]{6,32}$/;
const PREVIEW_ASSET = /^cache\/echo-files\/(?:mermaid-[A-Za-z0-9_-]+\.png|[a-z0-9]+-[a-z0-9]*-[0-9]+\.(?:png|jpg|jpeg|gif|webp|bmp|svg)|(?:pdf|rich|media)-view-[A-Za-z0-9_-]{8,32}\/[A-Za-z0-9_.-]+\.(?:png|jpg|jpeg|webp))$/;
const retiredPreviews = () => {
  const names = shared(RETIRED);
  return Array.isArray(names) ? names : [];
};

export const hasRetiredPreviews = () => retiredPreviews().length > 0;

function closeHelperForSession(name) {
  if (name.startsWith("rich-view-")) return "read_rich_file.py";
  if (name.startsWith("media-view-")) return "render_media.py";
  return "render_pdf.py";
}

function enqueueRetiredPreview(name) {
  const names = retiredPreviews();
  if (!names.includes(name)) setShared(RETIRED, [...names, name]);
}

export async function releasePreview(name) {
  const session = typeof name === "string" && SESSION_NAME.test(name);
  const remoteStage = typeof name === "string" && REMOTE_STAGE_DIR_RE.test(name);
  if (!session && !remoteStage && !(typeof name === "string" && PREVIEW_ASSET.test(name))) return;
  if (!windowVisible()) {
    enqueueRetiredPreview(name);
    return;
  }
  try {
    const res = session
      ? await exec("python3", ["-B", `${appHome()}/mods/echo-files/${closeHelperForSession(name)}`, "--close", name], { timeout: 5000 })
      : remoteStage
        ? await exec("/bin/rm", ["-rf", "--", `${appHome()}/cache/echo-files/${name}`], { timeout: 5000 })
        : await exec("rm", ["-f", "--", `${appHome()}/${name}`], {});
    if (!res || (typeof res.code === "number" && res.code !== 0)) {
      enqueueRetiredPreview(name);
    }
    return res;
  } catch {
    enqueueRetiredPreview(name);
  }
}

export function releaseRetiredPreviews(cx) {
  const names = retiredPreviews();
  if (!names.length || !windowVisible()) return;
  setShared(RETIRED, null);
  cx.spawn(async () => {
    const failed = [];
    await Promise.all(
      names.map(async (name) => {
        if (!windowVisible()) {
          failed.push(name);
          return;
        }
        try {
          const res = await releasePreview(name);
          if (res && typeof res.code === "number" && res.code !== 0) failed.push(name);
        } catch {
          failed.push(name);
        }
      }),
    );
    if (failed.length) {
      const merged = new Set([...retiredPreviews(), ...failed]);
      setShared(RETIRED, [...merged]);
    }
  });
}
