import { View, div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, exec } from "herdr";
import { glassLook, palette, safeZoom, whenWindowVisible, windowVisible } from "./hig-ui.js";
import { baseName } from "./files/model.js";
import { isLight } from "./files/file-icons.js";
import { releasePreview } from "./files/viewer-reads.js";
import { Badge, Message, PreviewLoading, PreviewNotice, TEXT, TextButton, codeFont } from "./views/ui.js";

const HELPER = () => `${appHome()}/mods/echo-files/render_media.py`;
const SESSION_RE = /^media-view-[A-Za-z0-9_-]{8,32}$/;
const VIDEO_RE = /\.(?:mp4|mov|webm|mkv|m4v|avi)$/i;
const AUDIO_RE = /\.(?:mp3|m4a|wav|flac|ogg|aac)$/i;
const AFPLAY_DIRECT_RE = /\.(?:mp3|m4a|wav|aac|aiff|aif|caf)$/i;
const SPEEDS = [1, 1.5, 2];
const BATCH_SECONDS = 5.0;
const BATCH_FPS = 12;
const AUDIO_CHUNK_SECONDS = 25.0;
const TICK_MS = 80;

export const isVideoFile = (path) => VIDEO_RE.test(path ?? "");
export const isAudioFile = (path) => AUDIO_RE.test(path ?? "");
export const isMediaPreviewFile = (path) => isVideoFile(path) || isAudioFile(path);

export function formatMediaTime(seconds) {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatBitrate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return "";
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

const makeMediaSessionToken = () =>
  `media-view-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

class MediaPlayerView extends View {
  init(p) {
    this.player = p.player;
  }

  render() {
    return this.player.closed
      ? div()
      : this.player.renderBody(this.player._viewerId, this.player._explicitTheme ?? palette());
  }
}

export class MediaPreview {
  constructor(owner, file, cx) {
    this.owner = owner;
    this.file = file;
    this._viewerId = owner?.viewerId ?? "media";
    this._specsCache = null;
    this._thumbsCache = null;
    this._waveformCache = null;
    this.session = makeMediaSessionToken();
    this.sessionReady = false;
    this.probing = false;
    this.closed = false;
    this.loading = true;
    this.error = null;
    this.version = "";
    this.failedVersion = "";
    this.meta = null;
    this.asset = null;
    this.decode = null;
    this.decodeEpoch = 0;

    // Playback state
    this.playing = false;
    this.position = 0;
    this.speed = 1;
    this.loop = false;
    this.muted = false;
    this.playEpoch = 0;
    this.seekEpoch = 0;
    this.playStartWall = 0;
    this.playStartPos = 0;
    this.batchReady = false;
    this.batchToken = null;
    this.batchFailures = 0;
    this.batchCursor = 0;
    this.frameQueue = [];
    this.audioGen = 0;
    this.audioActive = false;
    this.audioDirect = false;
    this.audioChunkEnd = 0;
    this.startingAudio = false;
    this.playTimer = null;
    this.keySeekTimer = null;
    this.keySeekTarget = null;

    // Scrubber interaction & responsive stage width
    this.stageWidth = 0;
    this.scrubWidth = 0;
    this.scrubbing = false;
    this.scrubWasPlaying = false;
    this.scrubPendingSec = null;

    // Copy info feedback
    this.copiedInfo = false;
    this.copyTimer = null;
    this.copyReceipt = null;
    this.focus = cx?.focus_handle?.() ?? null;
    this.viewEntity = typeof cx?.new === "function" ? cx.new(MediaPlayerView, { player: this }) : null;
  }

  notifySelf(cx) {
    if (this.closed) return;
    if (this.viewEntity && cx?.notify) cx.notify(this.viewEntity);
    else cx?.notify?.();
  }

  specsText(m) {
    if (this._specsCache?.meta === m) return this._specsCache.text;
    const specs = [];
    if (m.width > 0 && m.height > 0) specs.push(`${m.width}×${m.height}`);
    if (m.fps > 0) specs.push(`${m.fps} fps`);
    if (m.videoCodec) specs.push(m.videoCodec);
    if (m.audioCodec) specs.push(m.audioCodec);
    if (m.sampleRate > 0) specs.push(`${(m.sampleRate / 1000).toFixed(1)} kHz`);
    if (m.channels > 0) specs.push(m.channels === 1 ? "Mono" : m.channels === 2 ? "Stereo" : `${m.channels}ch`);
    if (m.bitrate > 0) specs.push(formatBitrate(m.bitrate));
    if (m.size > 0) specs.push(formatBytes(m.size));
    const text = specs.join(" · ");
    this._specsCache = { meta: m, text };
    return text;
  }

  visibleThumbsFor(thumbs, maxSlots) {
    if (this._thumbsCache?.thumbs === thumbs && this._thumbsCache.maxSlots === maxSlots) {
      return this._thumbsCache.items;
    }
    const items = [];
    if (thumbs.length > 0) {
      if (thumbs.length <= maxSlots) {
        for (let i = 0; i < thumbs.length; i++) items.push({ th: thumbs[i], origIdx: i });
      } else {
        for (let k = 0; k < maxSlots; k++) {
          const origIdx = Math.round((k * (thumbs.length - 1)) / (maxSlots - 1));
          items.push({ th: thumbs[origIdx], origIdx });
        }
      }
    }
    this._thumbsCache = { thumbs, maxSlots, items };
    return items;
  }

  waveformBarsFor(rawPeaks, barCount) {
    if (this._waveformCache?.peaks === rawPeaks && this._waveformCache.barCount === barCount) {
      return this._waveformCache.bars;
    }
    const bars = [];
    for (let i = 0; i < barCount; i++) {
      const s = Math.floor((i * rawPeaks.length) / barCount);
      const e = Math.max(s + 1, Math.floor(((i + 1) * rawPeaks.length) / barCount));
      let peak = 0;
      for (let j = s; j < e && j < rawPeaks.length; j++) {
        const v = Number(rawPeaks[j]);
        if (Number.isFinite(v) && v > peak) peak = v;
      }
      bars.push(Math.max(4, Math.round(Math.sqrt(Math.max(0, Math.min(1, peak))) * 112)));
    }
    this._waveformCache = { peaks: rawPeaks, barCount, bars };
    return bars;
  }

  duration() {
    return Number.isFinite(this.meta?.duration) ? Math.max(0, this.meta.duration) : 0;
  }

  infoText() {
    const m = this.meta;
    if (!m) return baseName(this.file?.path ?? "");
    const lines = [
      `File: ${baseName(this.file?.path ?? "")}`,
      `Type: ${m.kind === "video" ? "Video" : "Audio"} (${m.format})`,
    ];
    if (m.duration > 0) lines.push(`Duration: ${formatMediaTime(m.duration)} (${m.duration.toFixed(2)}s)`);
    if (m.width > 0 && m.height > 0) lines.push(`Resolution: ${m.width}×${m.height}`);
    if (m.fps > 0) lines.push(`Frame Rate: ${m.fps} fps`);
    if (m.videoCodec) lines.push(`Video Codec: ${m.videoCodec}`);
    if (m.audioCodec) lines.push(`Audio Codec: ${m.audioCodec}`);
    if (m.sampleRate > 0) lines.push(`Sample Rate: ${(m.sampleRate / 1000).toFixed(1)} kHz`);
    if (m.channels > 0) lines.push(`Channels: ${m.channels === 1 ? "Mono" : m.channels === 2 ? "Stereo" : `${m.channels} ch`}`);
    if (m.bitrate > 0) lines.push(`Bitrate: ${formatBitrate(m.bitrate)}`);
    if (m.size > 0) lines.push(`Size: ${formatBytes(m.size)}`);
    if (m.title) lines.push(`Title: ${m.title}`);
    if (m.artist) lines.push(`Artist: ${m.artist}`);
    if (m.album) lines.push(`Album: ${m.album}`);
    return lines.join("\n");
  }

  execVisible(bin, args, opts, cancelled = () => this.closed) {
    if (cancelled()) return Promise.resolve(null);
    return whenWindowVisible(() => (cancelled() ? null : exec(bin, args, opts)));
  }

  canPlayVideoStream() {
    const m = this.meta;
    if (!m || m.kind !== "video") return false;
    if (typeof m.canPlayVideo === "boolean") return m.canPlayVideo;
    return Boolean(m.hasFfmpeg);
  }

  canPlayAudioStream() {
    const m = this.meta;
    if (!m || !m.hasAudio || !m.hasAfplay) return false;
    if (typeof m.canPlayAudio === "boolean") return m.canPlayAudio;
    return true;
  }

  invalidatePendingMediaState() {
    this.seekEpoch++;
    this.playEpoch++;
    this.decode = null;
    this.frameQueue = [];
    this.batchCursor = 0;
    this.batchToken = null;
    this.batchReady = false;
    this.batchFailures = 0;
    this.keySeekTimer?.cancel?.();
    this.keySeekTimer = null;
    this.keySeekTarget = null;
    this.scrubPendingSec = null;
  }

  retry(cx) {
    if (this.closed) return;
    const oldSession = this.session;
    this.session = makeMediaSessionToken();
    this.sessionReady = false;
    if (oldSession && SESSION_RE.test(oldSession)) releasePreview(oldSession).catch(() => {});
    this.error = null;
    this.version = "";
    this.failedVersion = "";
    this.invalidatePendingMediaState();
    this.loading = true;
    this.notifySelf(cx);
    if (typeof cx?.spawn === "function") cx.spawn((taskCx) => this.start(taskCx));
    else this.start(cx);
  }

  async start(cx, knownVersion = "") {
    if (this.closed || this.probing || !this.file || this.file.on) return;
    const isPoll = Boolean(knownVersion);
    this.probing = true;
    if (!isPoll) {
      this.loading = true;
      this.error = null;
      this.notifySelf(cx);
    }
    try {
      if (!this.sessionReady) {
        if (!windowVisible()) {
          await whenWindowVisible(() => {});
          if (this.closed) return;
        }
        const hint = this.session || makeMediaSessionToken();
        this.session = hint;
        const opened = await this.execVisible("python3", ["-B", HELPER(), "--new", hint], { timeout: 6000 });
        if (!opened) return;
        let parsed = null;
        try { parsed = JSON.parse(opened.stdout); } catch {}
        const returned = parsed?.session;
        if (this.closed || parsed?.retired) {
          if (returned && SESSION_RE.test(returned) && !parsed?.retired) releasePreview(returned).catch(() => {});
          return;
        }
        if (opened.code !== 0) throw new Error(opened.stderr?.trim() || "Could not open media session.");
        if (!SESSION_RE.test(returned ?? "")) throw new Error("Invalid media preview session.");
        this.session = returned;
        this.sessionReady = true;
      }

      if (this.closed) return;
      const probeArgs = ["-B", HELPER(), "--probe", this.file.path, this.session];
      if (knownVersion) probeArgs.push(knownVersion);
      const probed = await this.execVisible("python3", probeArgs, { timeout: 20000 });
      if (!probed || this.closed) return;
      if (probed.code !== 0) {
        let errPayload = null;
        try { errPayload = JSON.parse(probed.stdout); } catch {}
        if (errPayload?.version) this.failedVersion = errPayload.version;
        const msg = probed.stderr?.trim() || errPayload?.error || "Could not inspect this media file.";
        if (/preview session is no longer available/i.test(msg)) {
          this.session = makeMediaSessionToken();
          this.sessionReady = false;
          this.version = "";
          this.failedVersion = "";
          this.invalidatePendingMediaState();
        }
        throw new Error(msg);
      }
      const meta = JSON.parse(probed.stdout);
      if (meta?.same === true) return;
      // Do not clobber live playback or scrubbing on a background poll; defer until paused.
      if (isPoll && (this.playing || this.scrubbing)) return;
      this.meta = meta;
      this.version = meta.version || "";
      this.failedVersion = "";
      this.loading = false;
      this.error = null;
      this.position = 0;
      this.invalidatePendingMediaState();
      this.asset = meta.kind === "video" && meta.poster ? meta.poster : null;
      this.notifySelf(cx);
    } catch (err) {
      if (this.closed) return;
      if (!isPoll || !this.meta || this.error) {
        this.loading = false;
        this.error = String(err?.message ?? "This media file could not be previewed.");
        this.notifySelf(cx);
      }
    } finally {
      this.probing = false;
    }
  }

  stageAsset(asset, cx) {
    if (this.closed || !asset || asset === this.asset) return;
    if (this.decode?.asset === asset) return;
    this.decode = { asset, epoch: ++this.decodeEpoch };
    this.notifySelf(cx);
  }

  finishDecode(candidate, size, cx) {
    if (this.closed || !candidate || this.decode !== candidate) return;
    if (!(size?.width > 0 && size?.height > 0)) return;
    this.decode = null;
    this.asset = candidate.asset;
    this.notifySelf(cx);
  }

  stopAudioNow(gen = ++this.audioGen, sessionOverride = null) {
    this.audioActive = false;
    this.startingAudio = false;
    const session = sessionOverride || this.session;
    if (!session || !SESSION_RE.test(session)) return;
    const args = ["-B", HELPER(), "--stop-audio", session];
    if (Number.isInteger(gen) && gen > 0) args.push(`gen:${gen}`);
    else if (typeof gen === "string" && gen) args.push(gen);
    // Always execute even if the window just hid or tab switched away.
    exec("python3", args, { timeout: 4000 }).catch(() => {});
  }

  async startAudio(startSec, epoch, cx, isContinuation = false) {
    if (this.closed || this.muted || !this.canPlayAudioStream() || !this.session) return;
    if (epoch !== this.playEpoch || !this.playing) return;
    const session = this.session;
    const gen = ++this.audioGen;
    const token = `t${gen}`;
    const dur = this.duration();
    const directEligible = this.meta.kind === "audio" && startSec <= 0.05 && this.speed === 1 && AFPLAY_DIRECT_RE.test(this.file?.path ?? "");
    const remaining = dur > 0 ? Math.max(0.5, dur - startSec + 0.15) : AUDIO_CHUNK_SECONDS;
    const chunkSec = directEligible ? 0 : Math.min(AUDIO_CHUNK_SECONDS, remaining);
    this.audioDirect = directEligible;
    this.audioChunkEnd = directEligible ? (dur > 0 ? dur : Infinity) : startSec + chunkSec;
    this.startingAudio = true;
    try {
      const res = await this.execVisible(
        "python3",
        ["-B", HELPER(), "--play-audio", this.file.path, startSec.toFixed(3), chunkSec.toFixed(3), String(this.speed), session, token],
        { timeout: 12000 },
        () => this.closed || this.muted || !this.playing || epoch !== this.playEpoch || gen !== this.audioGen,
      );
      if (!res) return;
      let out = null;
      try { out = JSON.parse(res.stdout); } catch {}
      const stale = this.closed || this.muted || !this.playing || epoch !== this.playEpoch || gen !== this.audioGen;
      if (stale) {
        if (out?.playing === true || (res.code === 0 && !out?.stale && !out?.superseded && !out?.retired)) {
          exec("python3", ["-B", HELPER(), "--stop-audio", session, `gen:${gen}`], { timeout: 4000 }).catch(() => {});
        }
        return;
      }
      if (res.code !== 0 || out?.playing !== true) {
        this.audioActive = false;
        this.startingAudio = false;
        if (out?.stale || out?.superseded || out?.retired) return;
        if (this.meta?.kind === "audio") {
          this.pause(cx);
          this.error = out?.reason || res.stderr?.trim() || "Audio playback could not start.";
          this.notifySelf(cx);
        }
        return;
      }
      this.audioActive = true;
      this.startingAudio = false;
      if (Number.isFinite(out.chunkDuration) && out.chunkDuration > 0) {
        this.audioChunkEnd = startSec + out.chunkDuration;
      }
      // Anchor playback clock when audio actually begins so A/V stays synchronized.
      this.playStartPos = startSec;
      this.playStartWall = Date.now();
      if (!isContinuation) {
        this.position = startSec;
        this.notifySelf(cx);
      }
    } catch {
      if (gen === this.audioGen) {
        this.audioActive = false;
        this.startingAudio = false;
        if (this.meta?.kind === "audio" && !this.closed && this.playing && epoch === this.playEpoch) {
          this.pause(cx);
          this.error = "Audio playback failed to start.";
          this.notifySelf(cx);
        }
      }
    } finally {
      if (gen === this.audioGen) this.startingAudio = false;
    }
  }

  async fetchBatch(startSec, epoch, cx, firstBatch = false) {
    if (this.closed || !this.session || !this.canPlayVideoStream()) return;
    if (this.batchToken || epoch !== this.playEpoch || !this.playing) return;
    const dur = this.duration();
    const span = dur > 0 ? Math.min(BATCH_SECONDS, Math.max(0.25, dur - startSec + 0.1)) : BATCH_SECONDS;
    if (dur > 0 && startSec >= dur) return;
    const reqToken = {};
    const reqVersion = this.version || this.meta?.version || "";
    this.batchToken = reqToken;
    try {
      const batchArgs = ["-B", HELPER(), "--batch", this.file.path, startSec.toFixed(3), span.toFixed(3), String(BATCH_FPS), this.session];
      if (reqVersion) batchArgs.push(reqVersion);
      const res = await this.execVisible(
        "python3",
        batchArgs,
        { timeout: 18000 },
        () => this.closed || epoch !== this.playEpoch || !this.playing,
      );
      if (!res || this.closed) return;
      const curVersion = this.version || this.meta?.version || "";
      if (res.code !== 0) {
        if (epoch !== this.playEpoch || !this.playing || (reqVersion && curVersion && reqVersion !== curVersion)) return;
        if (firstBatch) {
          this.pause(cx);
          this.error = res.stderr?.trim() || "Could not decode video playback frames.";
          this.notifySelf(cx);
        } else {
          this.batchFailures++;
          if (this.batchFailures >= 2) {
            this.pause(cx);
            this.error = res.stderr?.trim() || "Video frame decoding failed.";
            this.notifySelf(cx);
          }
        }
        return;
      }
      let out = null;
      try { out = JSON.parse(res.stdout); } catch {}
      const frames = Array.isArray(out?.frames) ? out.frames : [];
      const versionMismatch = Boolean(
        (out?.version && curVersion && out.version !== curVersion)
        || (reqVersion && curVersion && reqVersion !== curVersion),
      );
      if (epoch !== this.playEpoch || !this.playing || versionMismatch) {
        for (const f of frames) {
          if (f?.asset) releasePreview(f.asset).catch(() => {});
        }
        return;
      }
      if (frames.length) {
        this.batchFailures = 0;
        this.frameQueue.push(...frames);
        this.batchCursor = Math.max(this.batchCursor, startSec + span);
        if (firstBatch) {
          this.batchReady = true;
          this.playStartPos = startSec;
          this.playStartWall = Date.now();
          this.stageAsset(frames[0].asset, cx);
          this.startAudio(startSec, epoch, cx, false);
        }
        this.notifySelf(cx);
      } else if (firstBatch) {
        if (this.canPlayAudioStream()) {
          this.batchReady = true;
          this.playStartPos = startSec;
          this.playStartWall = Date.now();
          this.startAudio(startSec, epoch, cx, false);
        } else {
          this.pause(cx);
          this.error = "No playable video frames could be decoded.";
          this.notifySelf(cx);
        }
      } else {
        this.batchFailures++;
        if (this.batchFailures >= 2) {
          this.pause(cx);
          this.error = "No playable video frames could be decoded.";
          this.notifySelf(cx);
        }
      }
    } catch {
      if (epoch === this.playEpoch && !this.closed) {
        if (firstBatch) {
          this.pause(cx);
          this.error = "Video frame decoding timed out.";
          this.notifySelf(cx);
        } else {
          this.batchFailures++;
          if (this.batchFailures >= 2) {
            this.pause(cx);
            this.error = "Video frame decoding timed out.";
            this.notifySelf(cx);
          }
        }
      }
    } finally {
      if (this.batchToken === reqToken) this.batchToken = null;
    }
  }

  async fetchSingleFrame(sec, cx) {
    if (this.closed || !this.session || !this.canPlayVideoStream()) return;
    const epoch = ++this.seekEpoch;
    const reqVersion = this.version || this.meta?.version || "";
    try {
      const frameArgs = ["-B", HELPER(), "--frame", this.file.path, sec.toFixed(3), this.session];
      if (reqVersion) frameArgs.push(reqVersion);
      const res = await this.execVisible(
        "python3",
        frameArgs,
        { timeout: 12000 },
        () => this.closed || epoch !== this.seekEpoch || this.playing,
      );
      if (!res || this.closed) return;
      if (res.code !== 0) return;
      let out = null;
      try { out = JSON.parse(res.stdout); } catch {}
      const curVersion = this.version || this.meta?.version || "";
      const versionMismatch = Boolean(
        (out?.version && curVersion && out.version !== curVersion)
        || (reqVersion && curVersion && reqVersion !== curVersion),
      );
      if (epoch !== this.seekEpoch || this.playing || versionMismatch) {
        if (out?.asset) releasePreview(out.asset).catch(() => {});
        return;
      }
      if (out?.asset) this.stageAsset(out.asset, cx);
    } catch {}
  }

  canPlay() {
    if (!this.meta || this.error || !(this.duration() > 0)) return false;
    if (this.meta.kind === "video") {
      return Boolean((this.canPlayVideoStream() && this.asset) || this.canPlayAudioStream());
    }
    return this.canPlayAudioStream();
  }

  play(cx) {
    if (this.closed || !this.canPlay()) return;
    const dur = this.duration();
    if (dur > 0 && this.position >= dur - 0.1) this.position = 0;
    const epoch = ++this.playEpoch;
    this.stopAudioNow(++this.audioGen);
    this.playing = true;
    this.playStartPos = this.position;
    this.playStartWall = Date.now();
    this.frameQueue = [];
    this.batchCursor = this.position;
    this.batchToken = null;
    this.batchFailures = 0;

    if (this.canPlayVideoStream()) {
      this.batchReady = false;
      cx.spawn((taskCx) => this.fetchBatch(this.position, epoch, taskCx, true));
    } else {
      this.batchReady = true;
      cx.spawn((taskCx) => this.startAudio(this.position, epoch, taskCx, false));
    }

    this.playTimer?.cancel?.();
    this.playTimer = cx.timer.every(TICK_MS, (tickCx) => this.onTick(epoch, tickCx));
    this.notifySelf(cx);
  }

  onTick(epoch, cx) {
    if (this.closed || !this.playing || epoch !== this.playEpoch) {
      this.playTimer?.cancel?.();
      this.playTimer = null;
      return;
    }
    if (this.owner && typeof this.owner.viewerVisible === "function" && !this.owner.viewerVisible()) {
      this.pause(cx);
      return;
    }
    if (!this.batchReady) return;
    if (this.meta?.kind === "audio" && !this.muted && this.startingAudio && !this.audioActive) return;
    const dur = this.duration();
    const elapsed = ((Date.now() - this.playStartWall) / 1000) * this.speed;
    const nextPos = dur > 0 ? Math.min(dur, this.playStartPos + elapsed) : this.playStartPos + elapsed;
    this.position = nextPos;

    if (this.canPlayVideoStream()) {
      let chosen = null;
      while (this.frameQueue.length > 0 && this.frameQueue[0].time <= nextPos + 0.04) {
        chosen = this.frameQueue.shift();
      }
      if (chosen?.asset) this.stageAsset(chosen.asset, cx);
      if (dur > 0 && this.batchCursor < dur - 0.05 && this.batchCursor - nextPos < 3.8 && !this.batchToken) {
        cx.spawn((taskCx) => this.fetchBatch(this.batchCursor, epoch, taskCx, false));
      }
    }

    if (
      !this.muted &&
      this.canPlayAudioStream() &&
      !this.audioDirect &&
      !this.startingAudio &&
      this.audioActive &&
      Number.isFinite(this.audioChunkEnd) &&
      nextPos >= this.audioChunkEnd - 0.2 &&
      (dur <= 0 || nextPos < dur - 0.2)
    ) {
      cx.spawn((taskCx) => this.startAudio(nextPos, epoch, taskCx, true));
    }

    if (dur > 0 && nextPos >= dur - 0.03) {
      if (this.loop) {
        this.position = 0;
        this.play(cx);
        return;
      }
      this.position = dur;
      this.pause(cx);
      return;
    }
    this.notifySelf(cx);
  }

  pause(cx) {
    const wasPlaying = this.playing;
    this.playing = false;
    this.playEpoch++;
    this.playTimer?.cancel?.();
    this.playTimer = null;
    this.stopAudioNow(++this.audioGen);
    if (wasPlaying) this.notifySelf(cx);
  }

  togglePlay(cx) {
    if (this.playing) this.pause(cx);
    else this.play(cx);
  }

  seek(targetSec, cx, options = {}) {
    if (this.closed || !this.meta) return;
    const dur = this.duration();
    const clamped = dur > 0 ? Math.max(0, Math.min(dur, targetSec)) : Math.max(0, targetSec);
    const wantPlay = options.resume ?? this.playing;
    this.position = clamped;
    this.frameQueue = [];
    this.batchCursor = clamped;
    this.batchReady = false;
    if (dur > 0 && clamped >= dur - 0.05) {
      if (wantPlay && this.loop) {
        this.position = 0;
        this.play(cx);
        return;
      }
      this.position = dur;
      if (this.playing) this.pause(cx);
      else {
        this.stopAudioNow(++this.audioGen);
        this.notifySelf(cx);
      }
      if (this.canPlayVideoStream()) {
        cx.spawn((taskCx) => this.fetchSingleFrame(Math.max(0, dur - 0.05), taskCx));
      }
      return;
    }
    if (wantPlay) {
      this.play(cx);
    } else {
      this.stopAudioNow(++this.audioGen);
      this.notifySelf(cx);
      if (this.canPlayVideoStream()) {
        cx.spawn((taskCx) => this.fetchSingleFrame(clamped, taskCx));
      }
    }
  }

  step(deltaSec, cx) {
    this.seek(this.position + deltaSec, cx);
  }

  stepKey(deltaSec, isHeld, cx) {
    if (this.closed || !this.meta) return;
    if (!isHeld) {
      this.keySeekTimer?.cancel?.();
      this.keySeekTimer = null;
      this.keySeekTarget = null;
      this.step(deltaSec, cx);
      return;
    }
    const dur = this.duration();
    const base = this.keySeekTarget ?? this.position;
    const next = dur > 0 ? Math.max(0, Math.min(dur, base + deltaSec)) : Math.max(0, base + deltaSec);
    this.keySeekTarget = next;
    this.position = next;
    this.notifySelf(cx);
    this.keySeekTimer?.cancel?.();
    this.keySeekTimer = cx?.timer?.after(120, (tCx) => {
      this.keySeekTimer = null;
      const target = this.keySeekTarget;
      this.keySeekTarget = null;
      if (!this.closed && target !== null) this.seek(target, tCx);
    }) ?? null;
  }

  cycleSpeed(cx) {
    if (this.closed) return;
    const idx = SPEEDS.indexOf(this.speed);
    this.speed = SPEEDS[(idx + 1) % SPEEDS.length];
    if (this.playing) this.play(cx);
    else this.notifySelf(cx);
  }

  toggleLoop(cx) {
    if (this.closed) return;
    this.loop = !this.loop;
    this.notifySelf(cx);
  }

  toggleMute(cx) {
    if (this.closed) return;
    this.muted = !this.muted;
    if (this.muted) {
      this.stopAudioNow(++this.audioGen);
    } else if (this.playing) {
      const epoch = this.playEpoch;
      cx.spawn((taskCx) => this.startAudio(this.position, epoch, taskCx, false));
    }
    this.notifySelf(cx);
  }

  copyInfo(cx) {
    if (this.closed) return;
    cx.write_to_clipboard(this.infoText());
    this.copiedInfo = true;
    const receipt = (this.copyReceipt = {});
    this.copyTimer?.cancel?.();
    this.copyTimer = cx?.timer?.after(1500, (nextCx) => {
      this.copyTimer = null;
      if (this.copyReceipt === receipt && !this.closed) {
        this.copiedInfo = false;
        this.notifySelf(nextCx);
      }
    }) ?? null;
    this.notifySelf(cx);
  }

  positionFromEvent(e, inset = 0) {
    const dur = this.duration();
    if (!(dur > 0)) return null;
    const rawW = e.bounds?.width ? e.bounds.width / safeZoom() : this.scrubWidth;
    const width = Math.max(1, (rawW || 0) - inset * 2);
    const rawX = e.local_position?.x != null ? e.local_position.x / safeZoom() : null;
    if (!(width > 0) || rawX === null || !Number.isFinite(rawX)) return null;
    const ratio = Math.max(0, Math.min(1, (rawX - inset) / width));
    return ratio * dur;
  }

  seekFromEvent(e, cx, inset = 0) {
    const target = this.positionFromEvent(e, inset);
    if (target === null) return;
    this.seek(target, cx);
  }

  beginScrub(e, cx, inset = 0) {
    const target = this.positionFromEvent(e, inset);
    if (target === null) return;
    this.scrubbing = true;
    this.scrubWasPlaying = this.playing;
    if (this.playing) this.pause(cx);
    this.position = target;
    this.scrubPendingSec = target;
    this.notifySelf(cx);
  }

  moveScrub(e, cx, inset = 0) {
    if (this.closed || !this.scrubbing) return;
    const target = this.positionFromEvent(e, inset);
    if (target === null) return;
    this.position = target;
    this.scrubPendingSec = target;
    this.notifySelf(cx);
  }

  endScrub(cx) {
    if (!this.scrubbing) return;
    this.scrubbing = false;
    const target = this.scrubPendingSec ?? this.position;
    const resume = this.scrubWasPlaying;
    this.scrubPendingSec = null;
    this.scrubWasPlaying = false;
    if (this.closed || !this.meta) return;
    this.seek(target, cx, { resume });
  }

  close() {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.playing = false;
    this.scrubbing = false;
    this.scrubPendingSec = null;
    this.scrubWasPlaying = false;
    this.playEpoch++;
    this.seekEpoch++;
    const closeGen = ++this.audioGen;
    this.playTimer?.cancel?.();
    this.playTimer = null;
    this.keySeekTimer?.cancel?.();
    this.keySeekTimer = null;
    this.keySeekTarget = null;
    this.copyTimer?.cancel?.();
    this.copyTimer = null;
    this.copyReceipt = null;
    this.decode = null;
    this.frameQueue = [];
    this.batchToken = null;
    this.focus?.release?.();
    this.focus = null;
    this.viewEntity?.release?.();
    this.viewEntity = null;
    this._specsCache = null;
    this._thumbsCache = null;
    this._waveformCache = null;
    const session = this.session;
    this.session = null;
    this.audioActive = false;
    this.startingAudio = false;
    if (session && SESSION_RE.test(session)) {
      this.stopAudioNow(closeGen, session);
      if (!windowVisible()) {
        return exec("python3", ["-B", HELPER(), "--close", session], { timeout: 5000 })
          .then((res) => {
            if (!res || (typeof res.code === "number" && res.code !== 0)) {
              return releasePreview(session).catch(() => {});
            }
            return res;
          })
          .catch(() => releasePreview(session).catch(() => {}));
      }
      return releasePreview(session).catch(() => {});
    }
    return Promise.resolve();
  }

  renderScrubber(id, t, light) {
    const dur = this.duration();
    const ratio = dur > 0 ? Math.max(0, Math.min(1, this.position / dur)) : 0;
    const trackW = Math.max(120, this.scrubWidth || 0);
    const fillW = Math.round(trackW * ratio);
    const knobLeft = Math.max(0, Math.min(Math.max(0, trackW - 12), fillW - 6));

    return div()
      .id(id)
      .relative()
      .w_full()
      .h(22)
      .flex()
      .items_center()
      .cursor_pointer()
      .on_size_change(({ width }, cx) => {
        const logical = width / safeZoom();
        if (Number.isFinite(logical) && logical > 0 && Math.abs(logical - this.scrubWidth) > 1) {
          this.scrubWidth = logical;
          this.notifySelf(cx);
        }
      })
      .on_mouse_down("left", (e, cx) => {
        if (this.closed) return;
        this.focus?.focus?.();
        this.beginScrub(e, cx, 0);
      })
      .child(
        div()
          .relative()
          .w_full()
          .h(5)
          .rounded(3)
          .bg(light ? "#00000018" : "#ffffff20")
          .overflow_hidden()
          .child(div().h_full().w(fillW).bg(t.accent)),
      )
      .when(this.scrubWidth > 0 && dur > 0, (el) =>
        el.child(
          div()
            .absolute()
            .top(5)
            .left(knobLeft)
            .size(12)
            .rounded(6)
            .bg(t.accent)
            .border_1()
            .border_color(light ? "#ffffff" : "#00000066"),
        ),
      );
  }

  renderTransport(viewerId, t, light) {
    const dur = this.duration();
    const playable = this.canPlay();
    const bar = v_flex()
      .id(`media-transport-${viewerId}`)
      .flex_none()
      .w_full()
      .px(16)
      .py(10)
      .gap(6)
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(this.renderScrubber(`media-scrubber-${viewerId}`, t, light))
      .child(
        h_flex()
          .w_full()
          .gap(8)
          .items_center()
          .flex_wrap()
          .child(
            TextButton({
              id: `media-play-${viewerId}`,
              label: this.playing ? "Pause" : "Play",
              active: this.playing,
              disabled: !playable,
              onClick: (cx) => { this.focus?.focus?.(); this.togglePlay(cx); },
            }),
          )
          .child(
            TextButton({
              id: `media-back-${viewerId}`,
              label: "-2s",
              disabled: !(dur > 0),
              onClick: (cx) => { this.focus?.focus?.(); this.step(-2, cx); },
            }),
          )
          .child(
            TextButton({
              id: `media-fwd-${viewerId}`,
              label: "+2s",
              disabled: !(dur > 0),
              onClick: (cx) => { this.focus?.focus?.(); this.step(2, cx); },
            }),
          )
          .child(
            div()
              .font_family(codeFont())
              .text_size(TEXT.small)
              .text_color(t.muted)
              .child(`${formatMediaTime(this.position)} / ${formatMediaTime(dur)}`),
          )
          .child(div().flex_1().min_w(0))
          .child(
            TextButton({
              id: `media-speed-${viewerId}`,
              label: `${this.speed}×`,
              onClick: (cx) => { this.focus?.focus?.(); this.cycleSpeed(cx); },
            }),
          )
          .child(
            TextButton({
              id: `media-loop-${viewerId}`,
              label: "Loop",
              active: this.loop,
              onClick: (cx) => { this.focus?.focus?.(); this.toggleLoop(cx); },
            }),
          )
          .when(this.canPlayAudioStream(), (el) =>
            el.child(
              TextButton({
                id: `media-mute-${viewerId}`,
                label: this.muted ? "Unmute" : "Mute",
                active: this.muted,
                onClick: (cx) => { this.focus?.focus?.(); this.toggleMute(cx); },
              }),
            ),
          ),
      );
    return bar;
  }

  render(viewerId, t) {
    this._viewerId = viewerId;
    this._explicitTheme = t ?? null;
    if (this.viewEntity) return this.viewEntity;
    return this.renderBody(viewerId, t ?? palette());
  }

  renderBody(viewerId, t = palette()) {
    const light = isLight(t.surface);
    const look = glassLook(t);
    const cf = codeFont();

    if (this.error) {
      const name = this.file?.path ? baseName(this.file.path) : "";
      const ext = name.includes(".") ? name.split(".").pop().toUpperCase() : null;
      const needsOptionalTool = /ffmpeg|optional|install/i.test(this.error);
      return PreviewNotice(
        {
          id: `media-error-${viewerId}`,
          tone: needsOptionalTool ? "caution" : "error",
          title: needsOptionalTool
            ? `${ext || "Media"} Codec Needs Optional ffmpeg`
            : `Unable to Preview ${ext || "Media"}`,
          body: this.error,
          actions: [
            {
              id: `media-retry-${viewerId}`,
              label: "Retry",
              primary: true,
              onClick: (cx) => this.retry(cx),
            },
          ],
        },
        t,
      );
    }

    if (this.loading || !this.meta) return PreviewLoading("Loading media…", t);

    const m = this.meta;
    const specsLine = this.specsText(m);

    const topBar = h_flex()
      .id(`media-bar-${viewerId}`)
      .flex_none()
      .w_full()
      .min_h(34)
      .px(12)
      .py(5)
      .gap(8)
      .items_center()
      .flex_wrap()
      .border_b(1)
      .border_color(t.border)
      .child(Badge(m.format, t))
      .child(div().flex_1().min_w(120).text_size(TEXT.small).text_color(t.muted).truncate().child(specsLine))
      .child(
        div()
          .flex_none()
          .ml_auto()
          .child(
            TextButton({
              id: `media-copy-info-${viewerId}`,
              label: this.copiedInfo ? "Copied" : "Copy Info",
              onClick: (cx) => this.copyInfo(cx),
            }),
          ),
      );

    let stage;
    if (m.kind === "video") {
      const candidate = this.decode;
      const thumbs = Array.isArray(m.thumbs) ? m.thumbs : [];
      const activeThumb = thumbs.reduce(
        (best, th, idx) => (Math.abs(th.time - this.position) < best.dist ? { idx, dist: Math.abs(th.time - this.position) } : best),
        { idx: -1, dist: Infinity },
      ).idx;
      const filmAvail = Math.max(140, (this.stageWidth > 0 ? this.stageWidth : 560) - 32);
      const maxSlots = Math.max(2, Math.min(thumbs.length, Math.floor((filmAvail + 6) / 64)));
      const visibleThumbs = this.visibleThumbsFor(thumbs, maxSlots);

      stage = v_flex()
        .id(`media-video-stage-${viewerId}`)
        .flex_1()
        .min_w(0)
        .min_h(0)
        .p(16)
        .gap(12)
        .child(
          div()
            .id(`media-frame-box-${viewerId}`)
            .relative()
            .flex_1()
            .min_w(0)
            .min_h(0)
            .flex()
            .items_center()
            .justify_center()
            .rounded(10)
            .border_1()
            .border_color(t.border)
            .bg(look.contrast ? t.surface : "#0d0f14")
            .overflow_hidden()
            .cursor_pointer()
            .on_click((_e, cx) => {
              this.focus?.focus?.();
              this.togglePlay(cx);
            })
            .child(
              this.asset
                ? image(this.asset).size_full().accessibility_label(baseName(this.file.path))
                : Message("No video preview frame available."),
            )
            .when(Boolean(candidate), (el) =>
              el.child(
                div()
                  .id("media-decode")
                  .absolute()
                  .top(0)
                  .left(0)
                  .size(1)
                  .opacity(0)
                  .overflow_hidden()
                  .child(
                    div()
                      .id(`media-decode-${candidate.asset}`)
                      .absolute()
                      .top(0)
                      .left(0)
                      .on_size_change((size, cx) => this.finishDecode(candidate, size, cx))
                      .child(image(candidate.asset)),
                  ),
              ),
            ),
        )
        .when(visibleThumbs.length > 0, (el) =>
          el.child(
            h_flex()
              .id(`media-filmstrip-${viewerId}`)
              .flex_none()
              .w_full()
              .min_w(0)
              .gap(6)
              .items_center()
              .justify_center()
              .overflow_hidden()
              .children(
                visibleThumbs.map(({ th, origIdx }) =>
                  v_flex()
                    .id(`media-thumb-${viewerId}-${origIdx}`)
                    .flex_1()
                    .min_w(0)
                    .max_w(120)
                    .gap(2)
                    .items_center()
                    .cursor_pointer()
                    .on_click((_e, cx) => this.seek(th.time, cx))
                    .child(
                      div()
                        .w_full()
                        .h(52)
                        .rounded(6)
                        .overflow_hidden()
                        .border_1()
                        .border_color(origIdx === activeThumb ? t.accent : t.border)
                        .bg("#0d0f14")
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(image(th.asset).size_full()),
                    )
                    .child(
                      div()
                        .whitespace_nowrap()
                        .font_family(cf)
                        .text_size(10)
                        .text_color(origIdx === activeThumb ? t.accent : t.dim)
                        .child(formatMediaTime(th.time)),
                    ),
                ),
              ),
          ),
        );
    } else {
      const dur = this.duration();
      const ratio = dur > 0 ? Math.max(0, Math.min(1, this.position / dur)) : 0;
      const playheadPct = `${(ratio * 100).toFixed(2)}%`;
      const heading = m.title || baseName(this.file.path);
      const subline = [m.artist, m.album].filter(Boolean).join(" — ");
      const rawPeaks = Array.isArray(m.waveformPeaks) && m.waveformPeaks.length > 0 ? m.waveformPeaks : null;
      let waveformBody;
      if (rawPeaks) {
        const waveAvail = Math.max(120, (this.stageWidth > 0 ? this.stageWidth : 560) - 108);
        const barCount = Math.max(24, Math.min(72, Math.floor(waveAvail / 5)));
        const barHeights = this.waveformBarsFor(rawPeaks, barCount);
        const unplayedInk = look.contrast
          ? (light ? "#1d4ed8" : "#60a5fa")
          : (light ? "#2563ebd9" : "#5a9cf8d9");
        const barEls = new Array(barHeights.length);
        for (let idx = 0; idx < barHeights.length; idx++) {
          const played = dur > 0 && ((idx + 0.5) / barHeights.length) <= ratio;
          barEls[idx] = div()
            .flex_1()
            .min_w(1)
            .h(barHeights[idx])
            .rounded(2)
            .bg(played ? t.accent : unplayedInk);
        }
        waveformBody = div()
          .id(`media-waveform-bars-${viewerId}`)
          .relative()
          .w_full()
          .h_full()
          .flex()
          .items_center()
          .accessibility_label("Audio waveform")
          .child(div().absolute().left(10).right(10).h(1).bg(t.border))
          .child(
            h_flex()
              .w_full()
              .h_full()
              .px(10)
              .py(12)
              .items_center()
              .gap(2)
              .children(barEls),
          );
      } else {
        waveformBody = m.waveform
          ? image(m.waveform).w_full().h_full().accessibility_label("Audio waveform")
          : Message("Audio waveform unavailable");
      }

      stage = v_flex()
        .id(`media-audio-stage-${viewerId}`)
        .flex_1()
        .min_w(0)
        .min_h(0)
        .items_center()
        .justify_center()
        .p(24)
        .child(
          v_flex()
            .w_full()
            .max_w(720)
            .p(20)
            .gap(14)
            .rounded(14)
            .border_1()
            .border_color(t.border)
            .bg(t.raised)
            .child(
              v_flex()
                .gap(4)
                .child(div().text_size(16).font_semibold().truncate().child(heading))
                .when(Boolean(subline), (el) => el.child(div().text_size(TEXT.small).text_color(t.muted).truncate().child(subline))),
            )
            .child(
              div()
                .id(`media-waveform-${viewerId}`)
                .relative()
                .w_full()
                .h(140)
                .rounded(10)
                .border_1()
                .border_color(t.border)
                .bg(t.surface)
                .overflow_hidden()
                .cursor_pointer()
                .flex()
                .items_center()
                .justify_center()
                .on_mouse_down("left", (e, cx) => {
                  this.focus?.focus?.();
                  this.seekFromEvent(e, cx);
                })
                .child(waveformBody)
                .when(dur > 0, (el) =>
                  el.child(
                    div()
                      .absolute()
                      .top(0)
                      .bottom(0)
                      .left(playheadPct)
                      .w(2)
                      .bg(t.accent),
                  ),
                ),
            ),
        );
    }

    return v_flex()
      .id(`media-player-${viewerId}`)
      .flex_1()
      .min_w(0)
      .min_h(0)
      .on_size_change(({ width }, cx) => {
        if (this.closed) return;
        const logical = width / safeZoom();
        if (!Number.isFinite(logical) || logical <= 0) return;
        const prev = this.stageWidth;
        this.stageWidth = logical;
        const prevSlots = Math.floor((Math.max(140, (prev > 0 ? prev : 560) - 32) + 6) / 64);
        const nextSlots = Math.floor((Math.max(140, logical - 32) + 6) / 64);
        const prevBars = Math.floor(Math.max(120, (prev > 0 ? prev : 560) - 108) / 5);
        const nextBars = Math.floor(Math.max(120, logical - 108) / 5);
        if (prev <= 0 || prevSlots !== nextSlots || Math.abs(prevBars - nextBars) >= 4) {
          this.notifySelf(cx);
        }
      })
      .when(Boolean(this.focus), (el) => el.track_focus(this.focus).tab_stop(true))
      .on_mouse_up("left", (_e, cx) => {
        this.endScrub(cx);
      })
      .on_hover((hovered, cx) => {
        if (!hovered && this.scrubbing) this.endScrub(cx);
      })
      .on_mouse_move((e, cx) => {
        if (!this.closed && this.scrubbing) this.moveScrub(e, cx, 16);
      })
      .on_key_down((e, cx) => {
        if (this.closed) return;
        if (e.keystroke === "space") {
          cx.stop_propagation();
          if (!e.is_held) this.togglePlay(cx);
        } else if (e.keystroke === "left") {
          cx.stop_propagation();
          this.stepKey(-2, Boolean(e.is_held), cx);
        } else if (e.keystroke === "right") {
          cx.stop_propagation();
          this.stepKey(2, Boolean(e.is_held), cx);
        }
      })
      .child(topBar)
      .child(stage)
      .child(this.renderTransport(viewerId, t, light));
  }
}

export const mediaPreviewMethods = {
  isMediaCandidate() {
    return Boolean(this.file && isMediaPreviewFile(this.file.path));
  },

  resetMedia() {
    const old = this.media;
    this.media = null;
    return old ? old.close() : Promise.resolve();
  },

  pauseMedia(cx) {
    if (this.media?.playing) this.media.pause(cx);
  },

  readMedia(cx) {
    const file = this.file;
    if (!file || !isMediaPreviewFile(file.path)) return;
    if (this.isUnverifiedLocalLink?.()) return this.readFile?.(cx);
    if (file.on) return;
    if (this.media && this.media.file?.path === file.path) {
      const knownVersion = this.media.sessionReady
        ? (this.media.version || this.media.meta?.version || this.media.failedVersion || "")
        : "";
      if (!this.media.loading && !this.media.playing && !this.media.scrubbing && !this.media.probing && (knownVersion || !this.media.sessionReady)) {
        const player = this.media;
        cx.spawn((taskCx) => player.start(taskCx, knownVersion));
      }
      return;
    }
    this.media?.close();
    const player = new MediaPreview(this, file, cx);
    this.media = player;
    cx?.notify?.();
    cx.spawn((taskCx) => player.start(taskCx));
  },

  mediaView(t = palette()) {
    if (this.file?.on) {
      return PreviewNotice(
        {
          id: `media-remote-${this.viewerId}`,
          tone: "caution",
          title: "Local Files Only",
          body: "Video and audio previews are available for local files only.",
        },
        t,
      );
    }
    if (!this.media) return PreviewLoading("Loading media…", t);
    return this.media.render(this.viewerId);
  },
};
