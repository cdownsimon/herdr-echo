import ctypes
import json
import math
import os
import re
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import wave
from pathlib import Path

MOD_DIR = Path(__file__).resolve().parents[1]
MEDIA_HELPER = MOD_DIR / "render_media.py"
CACHE_DIR = MOD_DIR.parents[1] / "cache" / "echo-files"

FFMPEG_CANDIDATES = (
    shutil.which("ffmpeg"),
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    str(Path.home() / ".local/share/homebrew-shell-compat/bin/ffmpeg"),
)
FFMPEG = next((p for p in FFMPEG_CANDIDATES if p and Path(p).is_file() and os.access(p, os.X_OK)), None)


def run_media(*args):
    return subprocess.run(
        [sys.executable, "-B", str(MEDIA_HELPER), *args],
        capture_output=True,
        text=True,
        timeout=30,
    )


def _is_macos_sandboxed():
    if sys.platform != "darwin":
        return False
    try:
        libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
        libc.sandbox_check.restype = ctypes.c_int
        libc.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
        return libc.sandbox_check(os.getpid(), None, 0) != 0
    except Exception:
        return False


def _jpeg_dimensions(data: bytes):
    if len(data) < 4 or data[:2] != b"\xff\xd8":
        return None
    i = 2
    n = len(data)
    while i + 9 < n:
        if data[i] != 0xFF:
            i += 1
            continue
        while i < n and data[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = data[i]
        i += 1
        if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
            continue
        if i + 2 > n:
            break
        seg_len = struct.unpack(">H", data[i : i + 2])[0]
        if seg_len < 2 or i + seg_len > n:
            break
        if marker in (0xC0, 0xC1, 0xC2, 0xC3):
            h, w = struct.unpack(">HH", data[i + 3 : i + 7])
            return (w, h)
        i += seg_len
    return None


def make_wav(path: Path, seconds=1.2, rate=22050):
    n_frames = int(seconds * rate)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        samples = bytearray()
        for i in range(n_frames):
            val = int(16000 * math.sin(2 * math.pi * 440 * i / rate))
            samples.extend(struct.pack("<h", val))
        wf.writeframes(bytes(samples))


class MediaRenderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="media-test-"))
        self.fake_home = self.tmp / "herdr-home"
        mod_dir = self.fake_home / "mods" / "echo-files"
        mod_dir.mkdir(parents=True, exist_ok=True)
        self.media_helper = mod_dir / "render_media.py"
        shutil.copy2(MEDIA_HELPER, self.media_helper)
        self.cache_dir = self.fake_home / "cache" / "echo-files"
        self.sessions = []

    def run_helper(self, *args, extra_env=None):
        env = os.environ.copy()
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [sys.executable, "-B", str(self.media_helper), *args],
            capture_output=True,
            text=True,
            timeout=30,
            env=env,
        )

    def tearDown(self):
        for s in self.sessions:
            self.run_helper("--close", s)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def new_session(self):
        proc = self.run_helper("--new")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        name = json.loads(proc.stdout)["session"]
        self.sessions.append(name)
        return name

    def test_audio_probe_waveform_stop_and_close(self):
        wav = self.tmp / "tone.wav"
        make_wav(wav, seconds=1.5)
        session = self.new_session()
        proc = self.run_helper("--probe", str(wav), session)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["kind"], "audio")
        self.assertEqual(out["format"], "WAV")
        self.assertGreater(out["duration"], 1.0)
        self.assertTrue(out["hasAudio"])
        self.assertIsNotNone(out["waveform"])
        self.assertTrue((self.fake_home / out["waveform"]).is_file())

        stop = self.run_helper("--stop-audio", session)
        self.assertEqual(stop.returncode, 0, stop.stderr)
        self.assertTrue(json.loads(stop.stdout)["stopped"])

        close = self.run_helper("--close", session)
        self.assertEqual(close.returncode, 0, close.stderr)
        self.assertFalse((self.cache_dir / session).exists())
        self.sessions.remove(session)

    def test_early_close_tombstone_prevents_media_session_leak(self):
        token = "media-view-early1234"
        c = self.run_helper("--close", token)
        self.assertEqual(c.returncode, 0, c.stderr)
        n = self.run_helper("--new", token)
        self.assertEqual(n.returncode, 0, n.stderr)
        self.assertTrue(json.loads(n.stdout).get("retired"))
        self.assertFalse((self.cache_dir / token).exists())

    def test_corrupt_mp4_is_rejected_and_probe_known_version_short_circuits(self):
        bad = self.tmp / "corrupt.mp4"
        bad.write_bytes(b"not a valid mp4 stream at all 1234567890")
        session = self.new_session()
        proc = self.run_helper("--probe", str(bad), session)
        self.assertNotEqual(proc.returncode, 0)

        wav = self.tmp / "good.wav"
        make_wav(wav, seconds=0.6)
        ok_probe = self.run_helper("--probe", str(wav), session)
        self.assertEqual(ok_probe.returncode, 0, ok_probe.stderr)
        ver = json.loads(ok_probe.stdout)["version"]
        same = self.run_helper("--probe", str(wav), session, ver)
        self.assertEqual(same.returncode, 0, same.stderr)
        self.assertTrue(json.loads(same.stdout).get("same"))

    def test_play_audio_token_stop_and_close_teardown(self):
        if not shutil.which("afplay") and not Path("/usr/bin/afplay").is_file():
            self.skipTest("afplay not installed")
        wav = self.tmp / "long.wav"
        make_wav(wav, seconds=4.0)
        session = self.new_session()
        play = self.run_helper("--play-audio", str(wav), "0", "3.0", "1.0", session, "tok-a")
        self.assertEqual(play.returncode, 0, play.stderr)
        pid = json.loads(play.stdout)["pid"]

        # Mismatched stop token must not remove active PID record or kill active launch
        wrong_stop = self.run_helper("--stop-audio", session, "tok-old")
        self.assertEqual(wrong_stop.returncode, 0, wrong_stop.stderr)
        wrong_out = json.loads(wrong_stop.stdout)
        self.assertEqual(wrong_out.get("skipped"), True)
        self.assertEqual(wrong_out.get("stopped"), False)
        pid_file = self.cache_dir / session / "afplay.pid"
        self.assertTrue(pid_file.is_file(), "mismatched token must leave active afplay.pid intact")
        self.assertIn("tok-a", pid_file.read_text(encoding="utf-8"))

        # Close retires session and kills afplay cleanly
        close = self.run_helper("--close", session)
        self.assertEqual(close.returncode, 0, close.stderr)
        self.assertFalse((self.cache_dir / session).exists())
        self.sessions.remove(session)
        # Verify PID is no longer alive (allow brief kernel reap)
        import time
        alive = True
        for _ in range(20):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                alive = False
                break
            time.sleep(0.05)
        self.assertFalse(alive, f"afplay PID {pid} survived --close")

    def test_video_probe_frame_batch_and_close(self):
        if not FFMPEG or os.environ.get("HERDR_MEDIA_NO_FFMPEG") == "1":
            self.skipTest("optional ffmpeg disabled or not installed")
        # Use .mkv (an allowlisted FFMPEG_FALLBACK_EXTS container) so FFmpeg fallback is exercised cleanly
        mkv = self.tmp / "clip.mkv"
        synth = subprocess.run(
            [
                FFMPEG,
                "-nostdin",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=2:size=320x240:rate=15",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=2",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
                str(mkv),
            ],
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(synth.returncode, 0, synth.stderr)

        session = self.new_session()
        probe = self.run_helper("--probe", str(mkv), session)
        self.assertEqual(probe.returncode, 0, probe.stderr)
        meta = json.loads(probe.stdout)
        self.assertEqual(meta["kind"], "video")
        self.assertEqual(meta["width"], 320)
        self.assertEqual(meta["height"], 240)
        self.assertGreater(meta["duration"], 1.5)
        self.assertTrue(meta["hasAudio"])
        self.assertTrue(meta["hasFfmpeg"])
        self.assertTrue(meta["canPlayVideo"])
        self.assertTrue(meta["canPlayAudio"])
        self.assertIsNotNone(meta["poster"])
        self.assertRegex(Path(meta["poster"]).name, r"^poster-[0-9a-f]+\.jpg$")
        self.assertTrue((self.fake_home / meta["poster"]).is_file())
        self.assertGreaterEqual(len(meta["thumbs"]), 2)
        for item in meta["thumbs"]:
            self.assertRegex(Path(item["asset"]).name, r"^thumb-[0-9a-f]+-\d+\.jpg$")

        frame = self.run_helper("--frame", str(mkv), "0.75", session, meta["version"])
        self.assertEqual(frame.returncode, 0, frame.stderr)
        fout = json.loads(frame.stdout)
        self.assertEqual(fout["version"], meta["version"])
        self.assertTrue((self.fake_home / fout["asset"]).is_file())

        batch = self.run_helper("--batch", str(mkv), "0.0", "1.0", "6", session, meta["version"])
        self.assertEqual(batch.returncode, 0, batch.stderr)
        bout = json.loads(batch.stdout)
        self.assertEqual(bout["version"], meta["version"])
        self.assertGreaterEqual(len(bout["frames"]), 4)
        for item in bout["frames"]:
            self.assertTrue((self.fake_home / item["asset"]).is_file())

        close = self.run_helper("--close", session)
        self.assertEqual(close.returncode, 0, close.stderr)
        self.assertFalse((self.cache_dir / session).exists())
        self.sessions.remove(session)

    def test_monotonic_audio_gen_supersedes_out_of_order_launch(self):
        if not shutil.which("afplay") and not Path("/usr/bin/afplay").is_file():
            self.skipTest("afplay not installed")
        wav = self.tmp / "gen.wav"
        make_wav(wav, seconds=3.0)
        session = self.new_session()

        # Launch newer generation t3 first
        p3 = self.run_helper("--play-audio", str(wav), "0", "2.0", "1.0", session, "t3")
        self.assertEqual(p3.returncode, 0, p3.stderr)
        out3 = json.loads(p3.stdout)
        self.assertTrue(out3.get("playing"))
        pid3 = out3["pid"]

        # Stale out-of-order launch t1 must return superseded without killing t3 or overwriting afplay.pid
        p1 = self.run_helper("--play-audio", str(wav), "0", "2.0", "1.0", session, "t1")
        self.assertEqual(p1.returncode, 0, p1.stderr)
        out1 = json.loads(p1.stdout)
        self.assertFalse(out1.get("playing"))
        self.assertTrue(out1.get("superseded"))
        pid_file = self.cache_dir / session / "afplay.pid"
        self.assertTrue(pid_file.is_file())
        self.assertIn(f"{pid3}\nt3", pid_file.read_text(encoding="utf-8"))

        # Older stop gen:2 must skip t3, whereas gen:4 stops t3 and blocks future t3
        s2 = self.run_helper("--stop-audio", session, "gen:2")
        self.assertEqual(s2.returncode, 0, s2.stderr)
        self.assertEqual(json.loads(s2.stdout).get("skipped"), True)
        self.assertTrue(pid_file.is_file())

        s4 = self.run_helper("--stop-audio", session, "gen:4")
        self.assertEqual(s4.returncode, 0, s4.stderr)
        self.assertEqual(json.loads(s4.stdout).get("stopped"), True)
        self.assertFalse(pid_file.exists())

    def test_live_empty_media_session_survives_sweep_past_120s(self):
        import time
        session = self.new_session()
        sdir = self.cache_dir / session
        old = time.time() - 300
        os.utime(sdir, (old, old))
        lease = sdir / "session.lease"
        if lease.is_file():
            os.utime(lease, (old, old))
        # Allocating another session runs sweep_stale; live session under 24h must survive
        other = self.new_session()
        self.assertTrue(sdir.is_dir(), "live empty media session must not be swept at 120s")
        self.assertTrue((self.cache_dir / other).is_dir())

    def test_wav_self_contained_without_ffmpeg(self):
        no_ff = {"HERDR_MEDIA_NO_FFMPEG": "1"}
        wav = self.tmp / "self_contained.wav"
        make_wav(wav, seconds=2.5, rate=22050)
        session = self.new_session()

        probe = self.run_helper("--probe", str(wav), session, extra_env=no_ff)
        self.assertEqual(probe.returncode, 0, probe.stderr)
        meta = json.loads(probe.stdout)
        self.assertEqual(meta["kind"], "audio")
        self.assertEqual(meta["format"], "WAV")
        self.assertEqual(meta["audioCodec"], "PCM")
        self.assertEqual(meta["sampleRate"], 22050)
        self.assertEqual(meta["channels"], 1)
        self.assertGreater(meta["duration"], 2.0)
        self.assertTrue(meta["hasAudio"])
        self.assertFalse(meta["hasFfmpeg"])
        self.assertFalse(meta["canPlayVideo"])
        self.assertTrue(meta["canPlayAudio"])
        self.assertIsNotNone(meta["waveform"])
        self.assertRegex(Path(meta["waveform"]).name, r"^waveform-[0-9a-f]+\.png$")

        wave_file = self.fake_home / meta["waveform"]
        self.assertTrue(wave_file.is_file())
        png_bytes = wave_file.read_bytes()
        self.assertEqual(png_bytes[:8], b"\x89PNG\r\n\x1a\n")
        w, h = struct.unpack(">II", png_bytes[16:24])
        self.assertEqual((w, h), (960, 180))

        if shutil.which("afplay") or Path("/usr/bin/afplay").is_file():
            play = self.run_helper("--play-audio", str(wav), "0.5", "1.0", "1.0", session, "t1", extra_env=no_ff)
            self.assertEqual(play.returncode, 0, play.stderr)
            pout = json.loads(play.stdout)
            self.assertTrue(pout.get("playing"), pout)
            self.assertEqual(pout.get("chunkDuration"), 1.0)
            pid = pout["pid"]

            clip_name = pout.get("clip", "")
            self.assertRegex(clip_name, r"^clip-1-t1-[0-9a-f]+\.wav$")
            clip_wav = self.cache_dir / session / clip_name
            self.assertTrue(clip_wav.is_file(), "seeked WAV slice must be created without ffmpeg")
            with wave.open(str(clip_wav), "rb") as wf:
                sliced_dur = wf.getnframes() / float(wf.getframerate())
                self.assertGreaterEqual(sliced_dur, 0.9)
                self.assertLessEqual(sliced_dur, 1.1)

            stop = self.run_helper("--stop-audio", session, "gen:2", extra_env=no_ff)
            self.assertEqual(stop.returncode, 0, stop.stderr)
            self.assertTrue(json.loads(stop.stdout).get("stopped"))
            self.assertFalse(clip_wav.exists())

            close = self.run_helper("--close", session, extra_env=no_ff)
            self.assertEqual(close.returncode, 0, close.stderr)
            self.assertFalse((self.cache_dir / session).exists())
            self.sessions.remove(session)
            import time
            alive = True
            for _ in range(20):
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    alive = False
                    break
                time.sleep(0.05)
            self.assertFalse(alive, f"afplay PID {pid} survived --close")
        else:
            close = self.run_helper("--close", session, extra_env=no_ff)
            self.assertEqual(close.returncode, 0, close.stderr)
            self.assertFalse((self.cache_dir / session).exists())
            self.sessions.remove(session)

    def test_avfoundation_mp4_and_m4a_without_ffmpeg(self):
        if sys.platform != "darwin":
            self.skipTest("AVFoundation test requires macOS")
        if not FFMPEG:
            self.skipTest("ffmpeg required to synthesize test fixtures")
        no_ff = {"HERDR_MEDIA_NO_FFMPEG": "1"}

        mp4 = self.tmp / "avf_clip.mp4"
        synth_mp4 = subprocess.run(
            [
                FFMPEG,
                "-nostdin",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=2:size=320x240:rate=15",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=2",
                "-metadata",
                "title=AVF Clip",
                "-metadata",
                "artist=AVF Artist",
                "-metadata",
                "album=AVF Album",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
                str(mp4),
            ],
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(synth_mp4.returncode, 0, synth_mp4.stderr)

        m4a = self.tmp / "avf_tone.m4a"
        synth_m4a = subprocess.run(
            [
                FFMPEG,
                "-nostdin",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=523:duration=1.8",
                "-c:a",
                "aac",
                str(m4a),
            ],
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(synth_m4a.returncode, 0, synth_m4a.stderr)

        # 1. M4A probe, AVFoundation waveform PNG, and seeked AAC->WAV playback without ffmpeg
        audio_session = self.new_session()
        a_probe = self.run_helper("--probe", str(m4a), audio_session, extra_env=no_ff)
        self.assertEqual(a_probe.returncode, 0, a_probe.stderr)
        ameta = json.loads(a_probe.stdout)
        self.assertEqual(ameta["kind"], "audio")
        self.assertEqual(ameta["audioCodec"], "AAC")
        self.assertTrue(ameta["hasAudio"])
        self.assertFalse(ameta["hasFfmpeg"])
        self.assertFalse(ameta["canPlayVideo"])
        self.assertTrue(ameta["canPlayAudio"])
        self.assertGreater(ameta["duration"], 1.2)
        self.assertGreater(ameta["sampleRate"], 0)
        self.assertIsNotNone(ameta["waveform"])
        self.assertRegex(Path(ameta["waveform"]).name, r"^waveform-[0-9a-f]+\.png$")
        awave = self.fake_home / ameta["waveform"]
        self.assertTrue(awave.is_file())
        apng = awave.read_bytes()
        self.assertEqual(apng[:8], b"\x89PNG\r\n\x1a\n")
        self.assertEqual(struct.unpack(">II", apng[16:24]), (960, 180))

        if shutil.which("afplay") or Path("/usr/bin/afplay").is_file():
            aplay = self.run_helper("--play-audio", str(m4a), "0.4", "0.8", "1.0", audio_session, "t1", extra_env=no_ff)
            self.assertEqual(aplay.returncode, 0, aplay.stderr)
            apout = json.loads(aplay.stdout)
            self.assertTrue(apout.get("playing"), apout)
            aclip_name = apout.get("clip", "")
            self.assertRegex(aclip_name, r"^clip-1-t1-[0-9a-f]+\.wav$")
            aclip = self.cache_dir / audio_session / aclip_name
            self.assertTrue(aclip.is_file(), "AVAssetReader AAC->WAV slice must exist without ffmpeg")
            with wave.open(str(aclip), "rb") as wf:
                self.assertEqual(wf.getnchannels(), 2)
                self.assertEqual(wf.getframerate(), 44100)
                sdur = wf.getnframes() / float(wf.getframerate())
                self.assertGreaterEqual(sdur, 0.65)
                self.assertLessEqual(sdur, 0.95)
            self.run_helper("--stop-audio", audio_session, "gen:2", extra_env=no_ff)

        a_close = self.run_helper("--close", audio_session, extra_env=no_ff)
        self.assertEqual(a_close.returncode, 0, a_close.stderr)
        self.sessions.remove(audio_session)

        # 2. MP4 probe (metadata + tracks + duration) and AAC->WAV audio extraction without ffmpeg
        vid_session = self.new_session()
        v_probe = self.run_helper("--probe", str(mp4), vid_session, extra_env=no_ff)
        self.assertEqual(v_probe.returncode, 0, v_probe.stderr)
        vmeta = json.loads(v_probe.stdout)
        self.assertEqual(vmeta["kind"], "video")
        self.assertEqual(vmeta["width"], 320)
        self.assertEqual(vmeta["height"], 240)
        self.assertGreater(vmeta["fps"], 10.0)
        self.assertEqual(vmeta["videoCodec"], "H264")
        self.assertEqual(vmeta["audioCodec"], "AAC")
        self.assertEqual(vmeta["sampleRate"], 44100)
        self.assertEqual(vmeta["channels"], 1)
        self.assertGreater(vmeta["duration"], 1.5)
        self.assertTrue(vmeta["hasAudio"])
        self.assertFalse(vmeta["hasFfmpeg"])
        self.assertTrue(vmeta["canPlayAudio"])
        self.assertEqual(vmeta["title"], "AVF Clip")
        self.assertEqual(vmeta["artist"], "AVF Artist")
        self.assertEqual(vmeta["album"], "AVF Album")

        if shutil.which("afplay") or Path("/usr/bin/afplay").is_file():
            vplay = self.run_helper("--play-audio", str(mp4), "0.5", "1.0", "1.0", vid_session, "t1", extra_env=no_ff)
            self.assertEqual(vplay.returncode, 0, vplay.stderr)
            vpout = json.loads(vplay.stdout)
            self.assertTrue(vpout.get("playing"), vpout)
            vclip_name = vpout.get("clip", "")
            self.assertRegex(vclip_name, r"^clip-1-t1-[0-9a-f]+\.wav$")
            vclip = self.cache_dir / vid_session / vclip_name
            self.assertTrue(vclip.is_file(), "MP4 AAC->WAV audio slice must succeed without ffmpeg")
            with wave.open(str(vclip), "rb") as wf:
                self.assertEqual(wf.getnchannels(), 2)
                self.assertEqual(wf.getframerate(), 44100)
                vdur = wf.getnframes() / float(wf.getframerate())
                self.assertGreaterEqual(vdur, 0.85)
                self.assertLessEqual(vdur, 1.15)
            self.run_helper("--stop-audio", vid_session, "gen:2", extra_env=no_ff)

        # When running unsandboxed, unconditionally assert AVFoundation video poster, thumbs, frame,
        # AND sequential AVAssetReader batch frames all succeed with hasFfmpeg=False and canPlayVideo=True.
        unsandboxed = not _is_macos_sandboxed()
        if unsandboxed or vmeta.get("canPlayVideo"):
            self.assertFalse(vmeta["hasFfmpeg"], "hasFfmpeg must stay False for native .mp4")
            self.assertTrue(vmeta["canPlayVideo"], "canPlayVideo must be True when AVFoundation decodes video")
            self.assertIsNotNone(vmeta.get("poster"), "unsandboxed AVFoundation must decode MP4 poster")
            poster_file = self.fake_home / vmeta["poster"]
            self.assertTrue(poster_file.is_file())
            self.assertEqual(poster_file.read_bytes()[:3], b"\xff\xd8\xff")
            self.assertGreaterEqual(len(vmeta["thumbs"]), 2)
            for item in vmeta["thumbs"]:
                self.assertTrue((self.fake_home / item["asset"]).is_file())

            frame = self.run_helper("--frame", str(mp4), "0.75", vid_session, vmeta["version"], extra_env=no_ff)
            self.assertEqual(frame.returncode, 0, frame.stderr)
            fout = json.loads(frame.stdout)
            self.assertEqual(fout["version"], vmeta["version"])
            ffile = self.fake_home / fout["asset"]
            self.assertTrue(ffile.is_file())
            self.assertEqual(ffile.read_bytes()[:3], b"\xff\xd8\xff")

            batch = self.run_helper("--batch", str(mp4), "0.0", "1.0", "6", vid_session, vmeta["version"], extra_env=no_ff)
            self.assertEqual(batch.returncode, 0, batch.stderr)
            bout = json.loads(batch.stdout)
            self.assertEqual(bout["version"], vmeta["version"])
            self.assertGreaterEqual(len(bout["frames"]), 4)
            for item in bout["frames"]:
                bfile = self.fake_home / item["asset"]
                self.assertTrue(bfile.is_file())
                self.assertEqual(bfile.read_bytes()[:3], b"\xff\xd8\xff")

            if unsandboxed:
                # Also verify 1080p downscale via CGBitmapContext AND rotated video fallback path
                hd_mp4 = self.tmp / "avf_hd_rot.mp4"
                synth_hd = subprocess.run(
                    [
                        FFMPEG,
                        "-nostdin",
                        "-y",
                        "-f",
                        "lavfi",
                        "-i",
                        "testsrc=duration=1.2:size=1280x720:rate=12",
                        "-c:v",
                        "libx264",
                        "-pix_fmt",
                        "yuv420p",
                        str(hd_mp4),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
                self.assertEqual(synth_hd.returncode, 0, synth_hd.stderr)
                hd_batch = self.run_helper("--batch", str(hd_mp4), "0.0", "0.8", "6", vid_session, extra_env=no_ff)
                self.assertEqual(hd_batch.returncode, 0, hd_batch.stderr)
                hdb = json.loads(hd_batch.stdout)
                self.assertGreaterEqual(len(hdb["frames"]), 3)
                for item in hdb["frames"]:
                    jbytes = (self.fake_home / item["asset"]).read_bytes()
                    self.assertEqual(jbytes[:3], b"\xff\xd8\xff")
                    self.assertEqual(_jpeg_dimensions(jbytes), (960, 540))

                # Directly verify fast sequential AVAssetReader path succeeds (without falling back)
                reader_script = (
                    "import sys, time\n"
                    "sys.path.insert(0, %r)\n"
                    "import render_media as rm\n"
                    "rt = rm._get_avf()\n"
                    "assert rt is not None\n"
                    "sdir = rm.CACHE / %r\n"
                    "with rt.autorelease_pool():\n"
                    "    asset = rt.load_asset(rm.Path(%r))\n"
                    "    frames = rm._avf_render_batch_reader(rt, asset, 0.0, 0.8, 6.0, sdir, 'dr', time.monotonic() + 10.0, 960)\n"
                    "    assert frames and len(frames) >= 3, f'reader failed: {frames}'\n"
                ) % (str(self.media_helper.parent), vid_session, str(hd_mp4))
                rproc = subprocess.run(
                    [sys.executable, "-B", "-c", reader_script],
                    capture_output=True, text=True, timeout=20,
                    env={**os.environ, **no_ff},
                )
                self.assertEqual(rproc.returncode, 0, rproc.stderr)

                rot_mp4 = self.tmp / "avf_rot90.mp4"
                synth_rot = subprocess.run(
                    [
                        FFMPEG,
                        "-nostdin",
                        "-y",
                        "-display_rotation",
                        "90",
                        "-i",
                        str(mp4),
                        "-c",
                        "copy",
                        str(rot_mp4),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
                if synth_rot.returncode == 0:
                    rot_batch = self.run_helper("--batch", str(rot_mp4), "0.0", "0.8", "6", vid_session, extra_env=no_ff)
                    self.assertEqual(rot_batch.returncode, 0, rot_batch.stderr)
                    rb = json.loads(rot_batch.stdout)
                    self.assertGreaterEqual(len(rb["frames"]), 3)
        else:
            # Sandboxed without VTDecoderXPCService: Quick Look poster alone must NOT advertise playable video
            self.assertFalse(vmeta["canPlayVideo"])

        v_close = self.run_helper("--close", vid_session, extra_env=no_ff)
        self.assertEqual(v_close.returncode, 0, v_close.stderr)
        self.assertFalse((self.cache_dir / vid_session).exists())
        self.sessions.remove(vid_session)

    def test_avfoundation_avoids_appkit_and_handles_null_cfrelease_safely(self):
        if sys.platform != "darwin":
            self.skipTest("macOS AVFoundation check")
        bad = self.tmp / "bad_avf.mp4"
        bad.write_bytes(b"invalid video payload 987654321")
        out_jpg = self.tmp / "never.jpg"
        script = (
            "import sys; sys.path.insert(0, %r); "
            "import render_media as rm; "
            "assert rm.tool('ffmpeg') is None and rm.tool('ffprobe') is None; "
            "assert rm.avf_probe_asset(rm.Path(%r)) is None; "
            "assert rm.avf_extract_jpg(rm.Path(%r), 0.5, rm.Path(%r)) is False; "
            "rt = rm._get_avf(); assert rt is not None; "
            "rt.cf_release(0); rt.cf_release(None); "
            "assert not rt.objc.objc_getClass(b'NSApplication'), 'AppKit must never be loaded'"
        ) % (str(self.media_helper.parent), str(bad), str(bad), str(out_jpg))
        env = os.environ.copy()
        env["HERDR_MEDIA_NO_FFMPEG"] = "1"
        proc = subprocess.run(
            [sys.executable, "-B", "-c", script],
            capture_output=True,
            text=True,
            timeout=20,
            env=env,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(out_jpg.exists())

    def test_codex7_audio_gen_interleaving_preserves_newer_clip(self):
        if not shutil.which("afplay") and not Path("/usr/bin/afplay").is_file():
            self.skipTest("afplay not installed")
        wav = self.tmp / "race.wav"
        make_wav(wav, seconds=3.0)
        session = self.new_session()

        script = """
import json, sys, threading
from pathlib import Path
sys.path.insert(0, %r)
import render_media as rm

wav = Path(%r)
session = %r
sdir = rm.CACHE / session

orig_slice = rm.slice_wav_stdlib
gen1_decoding = threading.Event()
allow_gen1_finish = threading.Event()

def hook_slice(src, start, dur, out_wav):
    ok = orig_slice(src, start, dur, out_wav)
    if "clip-1-t1-" in out_wav.name:
        gen1_decoding.set()
        allow_gen1_finish.wait(timeout=10)
    return ok

rm.slice_wav_stdlib = hook_slice
results = {}

def run_gen1():
    results["g1"] = rm.play_audio(wav, "0.2", "1.5", "1.0", session, "t1")

t1 = threading.Thread(target=run_gen1)
t1.start()
assert gen1_decoding.wait(timeout=5), "gen 1 did not enter decode"

# While gen 1 is mid-decode, gen 3 claims audio.gen=3, decodes its own clip, and publishes
r3 = rm.play_audio(wav, "0.5", "1.5", "1.0", session, "t3")
results["g3"] = r3
assert r3.get("playing") is True, r3
clip3 = sdir / r3["clip"]
assert clip3.is_file(), "gen 3 clip must exist after publish"

# Now let gen 1 finish decoding and reach publication
allow_gen1_finish.set()
t1.join(timeout=10)

r1 = results["g1"]
assert r1.get("playing") is False, r1
assert r1.get("stale") is True, r1
assert r1.get("gen") == 3, r1

# Gen 3 clip MUST still exist and gen 1's own temp clip MUST have been cleaned up
assert clip3.is_file(), "stale gen 1 must NOT delete gen 3 clip"
remaining_clips = sorted(p.name for p in sdir.glob("clip-*.wav"))
assert remaining_clips == [r3["clip"]], remaining_clips
pid_text = (sdir / "afplay.pid").read_text(encoding="utf-8")
assert f"{r3['pid']}\\nt3\\n3\\n{r3['clip']}" in pid_text, pid_text

# Clean up afplay cleanly
rm.close_session(rm.CACHE, session)
print(json.dumps({"ok": True}))
""" % (str(self.media_helper.parent), str(wav), session)
        proc = subprocess.run(
            [sys.executable, "-B", "-c", script],
            capture_output=True,
            text=True,
            timeout=25,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
        self.assertTrue(json.loads(proc.stdout).get("ok"))
        self.sessions.remove(session)

    def test_codex9_version_mismatch_and_unique_probe_assets(self):
        wav = self.tmp / "refresh.wav"
        make_wav(wav, seconds=1.0)
        session = self.new_session()

        p1 = self.run_helper("--probe", str(wav), session)
        self.assertEqual(p1.returncode, 0, p1.stderr)
        m1 = json.loads(p1.stdout)
        self.assertRegex(Path(m1["waveform"]).name, r"^waveform-[0-9a-f]+\.png$")

        # Modify wav on disk and re-probe -> must produce a distinct waveform filename without overwriting old one
        make_wav(wav, seconds=1.4)
        p2 = self.run_helper("--probe", str(wav), session, m1["version"])
        self.assertEqual(p2.returncode, 0, p2.stderr)
        m2 = json.loads(p2.stdout)
        self.assertNotEqual(m1["version"], m2["version"])
        self.assertNotEqual(m1["waveform"], m2["waveform"])
        self.assertTrue((self.fake_home / m1["waveform"]).is_file(), "prior waveform must not be overwritten")
        self.assertTrue((self.fake_home / m2["waveform"]).is_file())

        if FFMPEG:
            ext = ".mp4" if os.environ.get("HERDR_MEDIA_NO_FFMPEG") == "1" else ".mkv"
            mkv = self.tmp / f"ver{ext}"
            synth = subprocess.run(
                [
                    FFMPEG, "-nostdin", "-y",
                    "-f", "lavfi", "-i", "testsrc=duration=1.5:size=320x240:rate=12",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(mkv),
                ],
                capture_output=True, text=True, timeout=20,
            )
            self.assertEqual(synth.returncode, 0, synth.stderr)

            vp1 = self.run_helper("--probe", str(mkv), session)
            self.assertEqual(vp1.returncode, 0, vp1.stderr)
            vm1 = json.loads(vp1.stdout)
            ver1 = vm1["version"]

            # Wrong expected_version rejected before decoding
            bad_frame = self.run_helper("--frame", str(mkv), "0.3", session, "wrong:version:0")
            self.assertNotEqual(bad_frame.returncode, 0)
            self.assertIn("changed on disk", bad_frame.stderr)

            bad_batch = self.run_helper("--batch", str(mkv), "0.0", "0.5", "4", session, "wrong:version:0")
            self.assertNotEqual(bad_batch.returncode, 0)
            self.assertIn("changed on disk", bad_batch.stderr)

            # Matching expected_version succeeds and returns version in JSON
            ok_frame = self.run_helper("--frame", str(mkv), "0.3", session, ver1)
            self.assertEqual(ok_frame.returncode, 0, ok_frame.stderr)
            self.assertEqual(json.loads(ok_frame.stdout)["version"], ver1)

            ok_batch = self.run_helper("--batch", str(mkv), "0.0", "0.5", "4", session, ver1)
            self.assertEqual(ok_batch.returncode, 0, ok_batch.stderr)
            self.assertEqual(json.loads(ok_batch.stdout)["version"], ver1)

            # Re-probe after modifying file produces unique poster and thumb filenames
            synth2 = subprocess.run(
                [
                    FFMPEG, "-nostdin", "-y",
                    "-f", "lavfi", "-i", "testsrc=duration=1.8:size=320x240:rate=12",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(mkv),
                ],
                capture_output=True, text=True, timeout=20,
            )
            self.assertEqual(synth2.returncode, 0, synth2.stderr)
            vp2 = self.run_helper("--probe", str(mkv), session, ver1)
            self.assertEqual(vp2.returncode, 0, vp2.stderr)
            vm2 = json.loads(vp2.stdout)
            self.assertNotEqual(vm1["poster"], vm2["poster"])
            self.assertTrue((self.fake_home / vm1["poster"]).is_file())
            self.assertTrue((self.fake_home / vm2["poster"]).is_file())
            if vm1["thumbs"] and vm2["thumbs"]:
                self.assertNotEqual(vm1["thumbs"][0]["asset"], vm2["thumbs"][0]["asset"])

            # Mid-decode modification causes --frame and --batch to unlink temp assets and fail cleanly
            mid_script = """
import os, sys, time
from pathlib import Path
sys.path.insert(0, %r)
import render_media as rm

mkv = Path(%r)
session = %r
sdir = rm.CACHE / session
ver = rm.fingerprint(mkv.stat())

orig_single = rm.render_single_jpg
orig_avf = rm.avf_extract_jpg
def mutating_single(*a, **kw):
    ok = orig_single(*a, **kw)
    now = time.time() + 10
    os.utime(mkv, (now, now))
    return ok

def mutating_avf(*a, **kw):
    ok = orig_avf(*a, **kw)
    now = time.time() + 10
    os.utime(mkv, (now, now))
    return ok

rm.render_single_jpg = mutating_single
rm.avf_extract_jpg = mutating_avf
before = set(p.name for p in sdir.iterdir())
try:
    rm.render_frame(mkv, "0.2", session, ver)
    raise AssertionError("expected MediaProblem on mid-decode file change")
except rm.MediaProblem as exc:
    assert "changed on disk" in str(exc), str(exc)
after = set(p.name for p in sdir.iterdir())
assert after == before, f"temp frame asset leaked: {after - before}"
""" % (str(self.media_helper.parent), str(mkv), session)
            mid_proc = subprocess.run(
                [sys.executable, "-B", "-c", mid_script],
                capture_output=True, text=True, timeout=20,
            )
            self.assertEqual(mid_proc.returncode, 0, mid_proc.stderr)

    def test_codex10_native_containers_never_invoke_ffmpeg_and_webm_clear_error(self):
        # Create poison ffmpeg & ffprobe executables in PATH that record any invocation
        poison_bin = self.tmp / "poison-bin"
        poison_bin.mkdir()
        marker = self.tmp / "ffmpeg_was_invoked.marker"
        for tool_name in ("ffmpeg", "ffprobe"):
            shim = poison_bin / tool_name
            shim.write_text(f"#!/bin/sh\necho invoked >> {str(marker)!r}\nexit 99\n", encoding="utf-8")
            shim.chmod(0o755)
        poison_env = {"PATH": f"{poison_bin}:/usr/bin:/bin"}

        session = self.new_session()

        # 1. Native .wav must NEVER invoke ffmpeg/ffprobe
        wav = self.tmp / "native.wav"
        make_wav(wav, seconds=1.0)
        p_wav = self.run_helper("--probe", str(wav), session, extra_env=poison_env)
        self.assertEqual(p_wav.returncode, 0, p_wav.stderr)
        m_wav = json.loads(p_wav.stdout)
        self.assertFalse(m_wav["hasFfmpeg"])
        self.assertTrue(m_wav["canPlayAudio"])
        self.assertFalse(marker.exists(), "ffmpeg/ffprobe must NEVER be invoked for .wav")

        # 2. Native .mp4 (both corrupt and valid) & .m4a must NEVER invoke ffmpeg/ffprobe
        bad_mp4 = self.tmp / "corrupt_native.mp4"
        bad_mp4.write_bytes(b"corrupt mp4 payload")
        self.run_helper("--probe", str(bad_mp4), session, extra_env=poison_env)
        self.run_helper("--frame", str(bad_mp4), "0.5", session, extra_env=poison_env)
        self.run_helper("--batch", str(bad_mp4), "0.0", "0.5", "4", session, extra_env=poison_env)
        self.assertFalse(marker.exists(), "ffmpeg/ffprobe must NEVER be invoked for .mp4")

        if FFMPEG:
            mp4 = self.tmp / "real_native.mp4"
            m4a = self.tmp / "real_native.m4a"
            subprocess.run(
                [FFMPEG, "-nostdin", "-y", "-f", "lavfi", "-i", "testsrc=duration=1.2:size=320x240:rate=12",
                 "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
                 "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(mp4)],
                capture_output=True, text=True, timeout=20, check=True,
            )
            subprocess.run(
                [FFMPEG, "-nostdin", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
                 "-c:a", "aac", str(m4a)],
                capture_output=True, text=True, timeout=20, check=True,
            )
            pm4a = self.run_helper("--probe", str(m4a), session, extra_env=poison_env)
            self.assertEqual(pm4a.returncode, 0, pm4a.stderr)
            self.assertFalse(json.loads(pm4a.stdout)["hasFfmpeg"])

            pmp4 = self.run_helper("--probe", str(mp4), session, extra_env=poison_env)
            self.assertEqual(pmp4.returncode, 0, pmp4.stderr)
            self.assertFalse(json.loads(pmp4.stdout)["hasFfmpeg"])
            self.run_helper("--frame", str(mp4), "0.3", session, extra_env=poison_env)
            self.run_helper("--batch", str(mp4), "0.0", "0.5", "4", session, extra_env=poison_env)
            self.assertFalse(marker.exists(), "ffmpeg/ffprobe must NEVER be invoked for native .mp4/.m4a")

        # 3. Allowlisted containers (.webm, .mkv, .ogg) without ffmpeg return clear error message
        no_ff = {"HERDR_MEDIA_NO_FFMPEG": "1"}
        for ext in (".webm", ".mkv", ".ogg"):
            sample = self.tmp / f"sample{ext}"
            sample.write_bytes(b"\x1a\x45\xdf\xa3dummy-container-bytes")
            res = self.run_helper("--probe", str(sample), session, extra_env=no_ff)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn(f"Previewing {ext} files requires optional ffmpeg (not installed).", res.stderr)

    def test_codex21_terminal_session_retirement_and_lock_preserved(self):
        token = "media-view-term12345"
        n1 = self.run_helper("--new", token)
        self.assertEqual(n1.returncode, 0, n1.stderr)
        self.assertEqual(json.loads(n1.stdout).get("session"), token)
        self.assertFalse(json.loads(n1.stdout).get("retired", False))
        self.assertTrue((self.cache_dir / token).is_dir())

        lock_path = self.cache_dir / f".{token}.lock"
        tombstone = self.cache_dir / f".{token}.retired"
        lock_ino_before = lock_path.lstat().st_ino

        c1 = self.run_helper("--close", token)
        self.assertEqual(c1.returncode, 0, c1.stderr)
        self.assertFalse((self.cache_dir / token).exists())
        self.assertTrue(tombstone.is_file(), "close_session must always write terminal .retired tombstone")
        self.assertTrue(lock_path.is_file(), "close_session must never unlink .lock while holding flock")
        self.assertEqual(lock_path.lstat().st_ino, lock_ino_before)

        # Repeated --new with same token MUST remain retired and keep tombstone + lock intact
        for _ in range(2):
            n_again = self.run_helper("--new", token)
            self.assertEqual(n_again.returncode, 0, n_again.stderr)
            out = json.loads(n_again.stdout)
            self.assertEqual(out.get("session"), token)
            self.assertTrue(out.get("retired"))
            self.assertFalse((self.cache_dir / token).exists())
            self.assertTrue(tombstone.is_file(), "new_session must never unlink .retired tombstone")
            self.assertEqual(lock_path.lstat().st_ino, lock_ino_before)

    def test_codex22_probe_same_refreshes_lease_and_validates_session(self):
        wav = self.tmp / "lease.wav"
        make_wav(wav, seconds=0.8)
        session = self.new_session()

        p1 = self.run_helper("--probe", str(wav), session)
        self.assertEqual(p1.returncode, 0, p1.stderr)
        ver = json.loads(p1.stdout)["version"]

        lease = self.cache_dir / session / "session.lease"
        old_mtime = time.time() - 1000.0
        os.utime(lease, (old_mtime, old_mtime))
        self.assertLess(lease.lstat().st_mtime, time.time() - 500.0)

        same = self.run_helper("--probe", str(wav), session, ver)
        self.assertEqual(same.returncode, 0, same.stderr)
        self.assertEqual(json.loads(same.stdout), {"same": True, "version": ver})
        self.assertGreater(
            lease.lstat().st_mtime,
            time.time() - 30.0,
            "--probe returning same:true must refresh session.lease heartbeat",
        )

        # If session dir is removed, --probe with matching known_version MUST fail instead of returning same:true
        shutil.rmtree(self.cache_dir / session)
        dead = self.run_helper("--probe", str(wav), session, ver)
        self.assertNotEqual(dead.returncode, 0)
        self.assertIn("session is no longer available", dead.stderr)
        self.sessions.remove(session)

    def test_r4_waveform_peaks_and_wcag_contrast_on_light_canvas(self):
        import struct
        import zlib

        wav = self.tmp / "contrast.wav"
        make_wav(wav, seconds=1.0)
        session = self.new_session()

        proc = self.run_helper("--probe", str(wav), session)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        meta = json.loads(proc.stdout)
        peaks = meta.get("waveformPeaks")
        self.assertIsInstance(peaks, list)
        self.assertGreaterEqual(len(peaks), 16)
        self.assertLessEqual(len(peaks), 120)
        self.assertTrue(all(isinstance(p, (int, float)) and 0.0 <= p <= 1.0 for p in peaks))
        self.assertGreater(max(peaks), 0.1)

        # Decode waveform PNG and verify dominant bar pixel composited over #ffffff has WCAG contrast >= 4.5:1
        png_bytes = (self.fake_home / meta["waveform"]).read_bytes()
        pos = 8
        w = h = 0
        idat = bytearray()
        while pos < len(png_bytes):
            ln = struct.unpack(">I", png_bytes[pos : pos + 4])[0]
            tag = png_bytes[pos + 4 : pos + 8]
            payload = png_bytes[pos + 8 : pos + 8 + ln]
            pos += 12 + ln
            if tag == b"IHDR":
                w, h = struct.unpack(">II", payload[:8])
            elif tag == b"IDAT":
                idat.extend(payload)
            elif tag == b"IEND":
                break
        raw = zlib.decompress(bytes(idat))
        stride = 1 + w * 4
        mid_row = raw[(h // 2) * stride + 1 : (h // 2) * stride + 1 + w * 4]
        best_alpha = 0
        best_rgba = None
        for x in range(w):
            r, g, b, a = mid_row[x * 4 : x * 4 + 4]
            if a > best_alpha:
                best_alpha = a
                best_rgba = (r, g, b, a)
        self.assertIsNotNone(best_rgba)
        self.assertGreaterEqual(best_alpha, 200)
        r, g, b, a = best_rgba
        alpha = a / 255.0
        # Composite over white (#ffffff)
        cr = r * alpha + 255.0 * (1.0 - alpha)
        cg = g * alpha + 255.0 * (1.0 - alpha)
        cb = b * alpha + 255.0 * (1.0 - alpha)

        def _lin(ch):
            s = ch / 255.0
            return s / 12.92 if s <= 0.03928 else ((s + 0.055) / 1.055) ** 2.4

        lum = 0.2126 * _lin(cr) + 0.7152 * _lin(cg) + 0.0722 * _lin(cb)
        contrast = (1.0 + 0.05) / (lum + 0.05)
        self.assertGreaterEqual(contrast, 4.5, f"waveform ink on white contrast {contrast:.2f} < 4.5 (rgba={best_rgba})")


if __name__ == "__main__":
    unittest.main()
