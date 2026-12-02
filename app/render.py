"""Project -> video.

Pipeline: narration per scene (cached) -> frame-exact timeline -> ASS subtitles -> one motion
clip per scene (cached) -> a single FFmpeg pass that joins clips (cut / crossfade / fade through
black), burns subtitles and muxes the narration track.

Timing rule: every scene lasts lead-in + its measured narration + a pause, rounded UP to whole
frames, so audio and video can never drift apart. Transitions happen entirely inside the pause
at the end of a scene, so they never overlap or clip speech.
"""
import hashlib
import json
import math
import random
import re
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path

import numpy as np
import soundfile as sf

from .config import CONFIG, EXPORTS_DIR, WORKSPACE
from .tts import SAMPLE_RATE, Cancelled
from .captions import title_has_text, write_ass

SEGMENT_VERSION = 5
CANVAS_SCALE = 3                     # zoom/pan on a 3x canvas so movement is sub-pixel smooth
MOTIONS = ["auto", "random", "static", "zoom_in", "zoom_out", "push_in", "pan_left", "pan_right", "pan_up",
           "pan_down", "drift", "shake"]
MOVES = ["zoom_in", "zoom_out", "push_in", "pan_left", "pan_right", "pan_up", "pan_down", "drift"]   # calm moves
INTENSITY = {"subtle": 0.07, "medium": 0.12, "strong": 0.18}
# Camera speed limit: a move covers at most this much (zoom/pan amount) per second, so short shots get a
# smaller move instead of the same move squeezed into less time (fast pans in short shots cause headaches).
MAX_MOVE_PER_SEC = 0.012
QUALITY = {"standard": ("medium", 21), "high": ("medium", 18), "max": ("slow", 16)}
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

SEGMENT_DIR = WORKSPACE / "cache" / "segments"
AUDIO_DIR = WORKSPACE / "cache" / "audio"
PREVIEW_DIR = WORKSPACE / "preview"
JOBS_DIR = WORKSPACE / "jobs"
for _d in (SEGMENT_DIR, AUDIO_DIR, PREVIEW_DIR, JOBS_DIR):
    _d.mkdir(parents=True, exist_ok=True)

DEFAULT_SETTINGS = {
    "voice": {"voice": "am_liam", "speed": 1.0},
    "timing": {"lead_in": 0.15, "scene_pause": 0.3, "sentence_pause": 0.2, "end_hold": 1.0,
               "silent_scene": 3.0},       # seconds a scene with an image but no narration is shown
    "subtitles": {"enabled": True, "font": "Arial Black", "size": 84, "color": "#FFFFFF",
                  "outline_color": "#000000", "outline": 6, "shadow": 2, "bold": True,
                  "uppercase": False, "position": 26, "position_x": 50, "max_width": 84,
                  "words_per_caption": 5},
    "imagegen": {"style": "", "no_text": True, "references": [], "continuity": True, "edit_prev": True},
    "story": {"continues_from": "",        # project file of the episode this one continues
              "world": "",                 # what the world looks like now (e.g. "a week into a zombie outbreak")
              "ruined": True},             # zombie stories: places look decayed; off = the outbreak just started
    "title": {"enabled": False, "lines": [{"text": "", "size": 90, "offset": 0}], "line_spacing": 85, "font": "Impact", "color": "#FFFFFF",
              "highlight": "#FF8A1F", "outline": 4, "outline_color": "#000000", "shadow": 2, "bold": False,
              "uppercase": True, "position_x": 50, "position_y": 5, "duration": 0},
    "watermark": {"enabled": False, "text": "", "font": "Arial", "size": 40, "color": "#FFFFFF",
                  "opacity": 70, "outline": 2, "outline_color": "#000000", "shadow": 1, "bold": True,
                  "anchor": "br", "position_x": 96, "position_y": 96},
    "music": {"enabled": False, "file": "", "name": "", "volume": 15, "duck": True, "fade_out": 2.0},
    "motion": {"default": "auto", "intensity": "medium", "fit": "contain", "cuts": False},
    "transition": {"type": "cut", "duration": 0.4},
    "export": {"output_dir": str(EXPORTS_DIR), "filename": "", "resolution": "1080x1920",
               "fps": 30, "quality": "high"},
}


class RenderError(Exception):
    pass


def merged_settings(project):
    """Project settings with defaults filled in for anything missing."""
    given = project.get("settings") or {}
    out = {}
    for section, defaults in DEFAULT_SETTINGS.items():
        out[section] = {**defaults, **(given.get(section) or {})}
    return out


# ---- jobs ------------------------------------------------------------------------------------
class Job:
    def __init__(self, kind):
        self.id = uuid.uuid4().hex[:10]
        self.kind = kind
        self.state = "running"          # running | done | error | cancelled
        self.stage = "Starting…"
        self.progress = 0.0
        self.error = None
        self.result = None
        self.started = time.time()
        self.proc = None
        self._cancel = threading.Event()

    def update(self, stage=None, progress=None):
        if stage is not None:
            self.stage = stage
        if progress is not None:
            self.progress = max(0.0, min(1.0, progress))

    def cancel(self):
        self._cancel.set()
        proc = self.proc
        if proc and proc.poll() is None:
            proc.kill()

    def cancelled(self):
        return self._cancel.is_set()

    def to_dict(self):
        return {"id": self.id, "kind": self.kind, "state": self.state, "stage": self.stage,
                "progress": round(self.progress, 4), "error": self.error, "result": self.result,
                "elapsed": round(time.time() - self.started, 1)}


def run_ffmpeg(args, job, cwd=None, duration=None, on_progress=None):
    cmd = [CONFIG["ffmpeg"], "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
           "-progress", "pipe:1", "-nostats", *args]
    proc = subprocess.Popen(cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, encoding="utf-8", errors="replace", creationflags=NO_WINDOW)
    job.proc = proc
    errors = []
    reader = threading.Thread(target=lambda: errors.extend(proc.stderr.readlines()), daemon=True)
    reader.start()
    for line in proc.stdout:
        if job.cancelled():
            proc.kill()
            break
        if duration and on_progress and line.startswith("out_time_us="):
            try:
                on_progress(min(1.0, int(line.split("=")[1]) / 1e6 / duration))
            except ValueError:
                pass
    proc.wait()
    reader.join(timeout=5)
    job.proc = None
    if job.cancelled():
        raise Cancelled()
    if proc.returncode != 0:
        detail = "".join(errors[-12:]).strip() or f"exit code {proc.returncode}"
        raise RenderError(f"FFmpeg failed: {detail}")


_probe_cache = {}


def image_size(path):
    st = Path(path).stat()
    key = (str(path), st.st_mtime, st.st_size)
    if key not in _probe_cache:
        out = subprocess.run([CONFIG["ffprobe"], "-v", "error", "-select_streams", "v:0",
                              "-show_entries", "stream=width,height", "-of", "json", str(path)],
                             capture_output=True, text=True, creationflags=NO_WINDOW)
        try:
            stream = json.loads(out.stdout)["streams"][0]
            _probe_cache[key] = (int(stream["width"]), int(stream["height"]))
        except (ValueError, KeyError, IndexError):
            raise RenderError(f"Could not read image: {Path(path).name}. Is it a valid PNG/JPG/WebP?")
    return _probe_cache[key]


# ---- narration + timeline --------------------------------------------------------------------
def validate(project):
    problems = []
    scenes = project.get("scenes") or []
    if not scenes:
        problems.append("Add at least one scene.")
    for i, scene in enumerate(scenes, 1):
        image = scene.get("image")
        if image and not Path(image).exists():      # no image at all is fine: that scene is black
            problems.append(f"Scene {i}: image not found ({Path(image).name}). Use Replace to locate it.")
        if not (scene.get("script") or "").strip() and not image:   # an image alone is a silent scene
            problems.append(f"Scene {i} is empty: add narration or an image.")
    music = merged_settings(project)["music"]
    if music["enabled"]:
        if not music["file"]:
            problems.append("Background music is on but no music file is chosen (Settings → Background music).")
        elif not Path(music["file"]).is_file():
            problems.append(f"Background music file not found ({Path(music['file']).name}). Choose it again.")
    if problems:
        raise RenderError("\n".join(problems))


def scene_audio_key(script, settings):
    v, t = settings["voice"], settings["timing"]
    raw = json.dumps([v["voice"], round(float(v["speed"]), 3), float(t["sentence_pause"]), script])
    return hashlib.sha1(raw.encode()).hexdigest()[:20]


def narrate(project, narrator, job, progress_span=(0.0, 1.0)):
    """Generate (or load cached) narration for every scene. Returns per-scene dicts."""
    s = merged_settings(project)
    voice, speed = s["voice"]["voice"], float(s["voice"]["speed"])
    scenes = project["scenes"]
    out = []
    a, b = progress_span
    for i, scene in enumerate(scenes):
        job.update(f"Narration: scene {i + 1} of {len(scenes)}", a + (b - a) * i / len(scenes))
        script = (scene.get("script") or "").strip()
        if script:
            audio, captions, fresh = narrator.scene(
                scene["script"], voice, speed, float(s["timing"]["sentence_pause"]),
                int(s["subtitles"]["words_per_caption"]), cancelled=job.cancelled)
            if not len(audio):
                raise RenderError(f"Scene {i + 1}: narration produced no audio. Check the script text.")
            key = scene_audio_key(scene["script"], s)
        else:   # image only: silence for the chosen length, no captions
            hold = max(0.5, float(s["timing"].get("silent_scene", 3.0)))
            audio, captions = np.zeros(int(round(hold * SAMPLE_RATE)), dtype=np.float32), []
            key = scene_audio_key(f"<silent {hold}>", s)
        wav = AUDIO_DIR / f"{key}.wav"
        if not wav.exists():
            sf.write(str(wav), audio, SAMPLE_RATE)
        out.append({"id": scene.get("id"), "audio": audio, "captions": captions,
                    "speech": len(audio) / SAMPLE_RATE, "audio_url": f"/api/audio/{key}.wav"})
    return out


def scene_hold(project, i):
    """Extra seconds the user asked scene i to stay on screen after its narration (0–30)."""
    scenes = project.get("scenes") or []
    try:
        return min(30.0, max(0.0, float(scenes[i].get("hold") or 0)))
    except (IndexError, TypeError, ValueError, AttributeError):
        return 0.0


def build_timeline(project, narration):
    """Frame-exact scene durations, the full narration track and global caption events."""
    s = merged_settings(project)
    fps = int(s["export"]["fps"])
    t = s["timing"]
    trans = s["transition"]
    d_frames = 0 if trans["type"] == "cut" else max(1, round(float(trans["duration"]) * fps))
    lead_in = max(0.0, float(t["lead_in"]))
    n = len(narration)
    scenes, frame = [], 0
    for i, item in enumerate(narration):
        last = i == n - 1
        if last:
            tail = max(0.2, float(t["end_hold"]))
        else:
            tail = max(0.0, float(t["scene_pause"]))
            if d_frames:
                tail = max(tail, d_frames / fps + 0.15)   # the whole transition fits in the pause
        tail += scene_hold(project, i)                    # per-scene extra seconds before moving on
        frames = math.ceil((lead_in + item["speech"] + tail) * fps - 1e-6)
        scenes.append({**item, "start_frame": frame, "frames": frames,
                       "start": frame / fps, "duration": frames / fps})
        frame += frames
    total_frames = frame
    total = total_frames / fps

    track = np.zeros(int(round(total * SAMPLE_RATE)) + 1, dtype=np.float32)
    events = []
    for i, sc in enumerate(scenes):
        at = int(round((sc["start"] + lead_in) * SAMPLE_RATE))
        track[at:at + len(sc["audio"])] = sc["audio"][:len(track) - at]
        visual_end = (scenes[i + 1]["start"] - d_frames / fps) if i < n - 1 else total
        for c in sc["captions"]:
            events.append({"scene": i, "start": sc["start"] + lead_in + c["start"],
                           "end": sc["start"] + lead_in + c["end"], "text": c["text"],
                           "limit": visual_end})
    # Hold each caption until the next one when the gap is short; otherwise linger briefly.
    for j, ev in enumerate(events):
        nxt = events[j + 1] if j + 1 < len(events) else None
        if nxt and nxt["scene"] == ev["scene"] and nxt["start"] - ev["end"] < 0.6:
            ev["end"] = nxt["start"]
        else:
            ev["end"] = min(ev["end"] + 0.3, ev["limit"], nxt["start"] if nxt else total)
        ev["end"] = max(ev["end"], ev["start"] + 0.2)
    return {"fps": fps, "scenes": scenes, "total": total, "total_frames": total_frames,
            "track": track, "events": events, "d_frames": d_frames}


# ---- per-scene motion clips ------------------------------------------------------------------
# Impact ACTIONS happening now ("slams into", "bites them", "an explosion rattles"), not mentions ("the crash").
IMPACT = re.compile(r"\b(an explosion|explodes?|exploded|blasts? (through|open)|crashes|crashed|crashing|slams?|slammed|"
                    r"smash(es|ed)|collides?|collided|bites?|bit|lunges?|lunged|shoves?|shoved|tackles?|tackled|"
                    r"hits|punch(es|ed)|kicks? (in|open|down)|shatters?|shattered|bursts? (in|through|open)|"
                    r"gunshots?|shoots|rams|rammed|crashes into|attacks? (you|him|her|them|maya|the \w+))\b", re.I)
TENSION = re.compile(r"\b(stare\w*|staring|freez\w*|froze|realiz\w*|face|eyes|silen\w*|quiet|hold your breath|"
                     r"footsteps?|stops?|listen\w*|creak\w*|whisper\w*|chime\w*|slowly|suddenly|gray|grey)\b", re.I)
LOOK_DOWN = re.compile(r"\b(look\w* down|below|down at|from the window|street below|steeply)\b", re.I)
LOOK_UP = re.compile(r"\b(look\w* up|above|overhead|ceiling|tower\w*|rooftops?)\b", re.I)


def auto_motion(text, index, previous, rng):
    """A camera move that fits the narration: a shake on impacts, a push-in on tense beats, a tilt when
    looking down or up, a reveal on the opening shot, otherwise a varied calm move."""
    if IMPACT.search(text) and previous != "shake":
        return "shake"
    if index == 0:
        return "zoom_out"
    if LOOK_DOWN.search(text) and previous != "pan_down":
        return "pan_down"
    if LOOK_UP.search(text) and previous != "pan_up":
        return "pan_up"
    if TENSION.search(text) and previous != "push_in":
        return "push_in"
    return rng.choice([m for m in MOVES if m not in (previous, "push_in")])


def resolve_motions(project):
    """Per scene: (move, picked automatically, variant 0..1 for its direction/focus)."""
    s = merged_settings(project)
    result, previous = [], None
    for i, scene in enumerate(project["scenes"]):
        motion = scene.get("motion") or "default"
        if motion == "default":
            motion = s["motion"]["default"]
        rng = random.Random(f"{scene.get('id')}-{i}")
        picked = motion in ("random", "auto")
        if motion == "auto":
            motion = auto_motion(scene.get("script") or "", i, previous, rng)
        elif motion == "random":
            motion = rng.choice([m for m in MOVES if m != previous])
        elif motion not in MOTIONS:
            motion = "zoom_in"
        result.append((motion, picked, rng.random()))
        previous = motion
    return result


def _fit_mode(fit):
    # Older projects saved "auto"/"blur"; those now use contain so artwork is never cropped.
    return "cover" if fit == "cover" else "contain"


def _contain_box(size, cw, ch, scale=1.0):
    """Position (x, y, w, h) of the whole image fitted inside a cw x ch canvas, centered."""
    iw, ih = size
    f = min(cw * scale / iw, ch * scale / ih)
    bw, bh = max(2, int(iw * f) // 2 * 2), max(2, int(ih * f) // 2 * 2)
    return (cw - bw) // 2, (ch - bh) // 2, bw, bh


def _move(motion, r, m, frames, fps, variant):
    """zoompan z/x/y expressions for a move. r = intensity, m = extra zoom margin for pans,
    variant (0..1) picks direction/focus. Progress is eased (slow start, slow end) so moves feel filmed."""
    p = f"(on/{max(frames - 1, 1)})"
    e = f"(0.5-0.5*cos(PI*{p}))"                       # eased 0 -> 1
    cx, cy = "(iw-iw/zoom)/2", "(ih-ih/zoom)/2"
    rx, ry = "(iw-iw/zoom)", "(ih-ih/zoom)"
    fx = 0.3 if variant < 0.5 else 0.7                 # push-in aims at the left or right third
    fy = 0.4
    if motion == "zoom_in":
        return f"1+{r:.4f}*{e}", cx, cy
    if motion == "zoom_out":
        return f"1+{r * 1.3:.4f}*(1-{e})", cx, cy
    if motion == "push_in":                            # in AND toward a third: reads as tension
        return f"1+{r * 1.6:.4f}*{e}", f"{rx}*(0.5+({fx}-0.5)*{e})", f"{ry}*(0.5+({fy}-0.5)*{e})"
    if motion == "pan_left":
        return f"{1 + r + m:.4f}", f"{rx}*(1-{e})", cy
    if motion == "pan_right":
        return f"{1 + r + m:.4f}", f"{rx}*{e}", cy
    if motion == "pan_up":
        return f"{1 + r + m:.4f}", cx, f"{ry}*(1-{e})"
    if motion == "pan_down":
        return f"{1 + r + m:.4f}", cx, f"{ry}*{e}"
    if motion == "drift":                              # diagonal glide with a slight push
        x0, x1 = (0.15, 0.85) if variant < 0.5 else (0.85, 0.15)
        return (f"{1 + r + m:.4f}+{r * 0.5:.4f}*{e}", f"{rx}*({x0}+({x1 - x0:.2f})*{e})", f"{ry}*(0.75-0.5*{e})")
    if motion == "shake":                              # impact: punch-in and a jolt that settles, then a slow push
        decay = f"exp(-on/{fps * 0.35:.3f})"
        return (f"{1 + r + m:.4f}+{r * 0.5:.4f}*{e}+0.05*exp(-on/{fps * 0.15:.3f})",
                f"{rx}*(0.5+0.4*sin(on*2.3)*{decay})", f"{ry}*(0.5+0.4*cos(on*2.9)*{decay})")
    return "1", "0", "0"


def segment_filter(motion, frames, width, height, fps, fit, intensity, size=None, allow_zoom_fallback=False,
                   variant=0.5, crop=None):
    """Returns (filter_graph, effective_motion). crop (x, y, w, h): use only that part of the picture
    (a punch-in shot); it has the picture's shape, so it fills the frame like the whole picture would."""
    cw, ch = width * CANVAS_SCALE, height * CANVAS_SCALE
    head = f"[0:v]crop={crop[2]}:{crop[3]}:{crop[0]}:{crop[1]}," if crop else "[0:v]"
    if crop:
        size = (crop[2], crop[3])
    full = INTENSITY.get(intensity, INTENSITY["subtle"])
    r = min(full, MAX_MOVE_PER_SEC * frames / fps)
    slow = r / full                       # short shot -> the pan margin shrinks with the move
    if motion not in MOTIONS or motion in ("auto", "random"):
        motion = "static"
    if fit == "contain":
        # The picture sits at a FIXED place on the black background (edges never move); the camera
        # moves inside the picture, so a thin band at its edges is briefly out of view during a move.
        bx, by, bw, bh = _contain_box(size, width, height)
        sw, sh = bw * CANVAS_SCALE, bh * CANVAS_SCALE          # draw the moves on a 3x copy: sub-pixel smooth
        z, x, y = _move(motion, r, 0.01 * slow, frames, fps, variant)
        return (f"{head}scale={sw}:{sh}:flags=lanczos,setsar=1,format=rgb24[c];"
                f"[c]zoompan=z='{z}':x='{x}':y='{y}':d={frames}:s={bw}x{bh}:fps={fps},"
                f"pad={width}:{height}:{bx}:{by}:color=black,scale=out_range=tv,format=yuv420p[v]"), motion
    canvas = (f"{head}scale={cw}:{ch}:force_original_aspect_ratio=increase:flags=lanczos,"
              f"crop={cw}:{ch},setsar=1[c]")
    z, x, y = _move(motion, r, 0.03 * slow, frames, fps, variant)
    return (f"{canvas};[c]zoompan=z='{z}':x='{x}':y='{y}':d={frames}:s={width}x{height}:fps={fps},"
            f"scale=out_range=tv,format=yuv420p[v]"), motion


def render_segment(image, motion, frames, width, height, fps, fit, intensity, preview, job,
                   allow_zoom_fallback=False, variant=0.5, crop=None):
    """Render (or reuse) one scene clip. Returns (path, movement actually used)."""
    if not image:
        return render_blank(frames, width, height, fps, preview, job), "static"
    st = Path(image).stat()
    fit = _fit_mode(fit)
    graph, used = segment_filter(motion, frames, width, height, fps, fit, intensity,
                                 image_size(image), allow_zoom_fallback, variant, crop)
    key = hashlib.sha1(json.dumps([SEGMENT_VERSION, str(image), st.st_mtime, st.st_size, graph,
                                   frames, preview]).encode())
    out = SEGMENT_DIR / f"{key.hexdigest()[:24]}.mp4"
    if out.exists():
        out.touch()
        return out, used
    # Intermediate clips: re-encoded once more in the final pass, so CRF 15 is visually lossless.
    preset, crf = ("veryfast", 23) if preview else ("veryfast", 15)
    tmp = out.with_name(out.stem + ".part.mp4")
    try:
        run_ffmpeg(["-i", str(image), "-filter_complex", graph,
                    "-map", "[v]", "-frames:v", str(frames), "-an", "-c:v", "libx264",
                    "-preset", preset, "-crf", str(crf), "-pix_fmt", "yuv420p", str(tmp)], job)
        tmp.replace(out)
    finally:
        tmp.unlink(missing_ok=True)
    return out, used


CROP_MOVES = ["zoom_in", "zoom_out"]
SIDEWAYS = ("pan_left", "pan_right", "pan_up", "pan_down", "drift", "shake")


def render_scene(image, motion, frames, width, height, fps, fit, intensity, preview, job, allow_zoom_fallback,
                 variant, shots, extra_images=()):
    """One scene clip. shots: frame lengths from cuts.plan — the first shot is the whole picture with the
    scene's move. With extra_images (real extra camera angles of the same moment), the next shots show those
    pictures; otherwise they are punch-in crops of the first picture. Each later shot gets a calm move of its
    own, and the shots are joined with hard cuts."""
    if not image or len(shots) < 2:
        return render_segment(image, motion, frames, width, height, fps, fit, intensity, preview, job,
                              allow_zoom_fallback, variant)
    from . import cuts
    boxes = None if extra_images else cuts.crops(image, image_size(image))
    rng = random.Random(f"{image}-{frames}")
    if motion in SIDEWAYS and not extra_images:     # punch-in crops only: keep those to zooms
        motion = "zoom_in"
    pieces, used, last = [], motion, motion
    for k, n in enumerate(shots):
        if k == 0:
            clip, used = render_segment(image, motion, n, width, height, fps, fit, intensity, preview, job,
                                        allow_zoom_fallback, variant)
        elif extra_images:
            # Real extra angles are full pictures: any calm move works, never the same move twice in a row.
            move = rng.choice([m for m in MOVES if m != last])
            last = move
            clip, _ = render_segment(extra_images[(k - 1) % len(extra_images)], move, n, width, height, fps, fit,
                                     intensity, preview, job, False, rng.random())
        else:
            move = rng.choice(CROP_MOVES)
            clip, _ = render_segment(image, move, n, width, height, fps, fit, "subtle", preview, job,
                                     False, rng.random(), boxes[(k - 1) % len(boxes)])
        pieces.append(clip)
    key = hashlib.sha1(json.dumps([SEGMENT_VERSION, "cuts", [str(p) for p in pieces]]).encode())
    out = SEGMENT_DIR / f"{key.hexdigest()[:24]}.mp4"
    if out.exists():
        out.touch()
        return out, used
    listing = out.with_suffix(".txt")
    listing.write_text("".join(f"file '{p.as_posix()}'\n" for p in pieces), encoding="utf-8")
    tmp = out.with_name(out.stem + ".part.mp4")
    try:   # same encoder settings for every shot, so they join without re-encoding
        run_ffmpeg(["-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", str(tmp)], job)
        tmp.replace(out)
    finally:
        tmp.unlink(missing_ok=True)
        listing.unlink(missing_ok=True)
    return out, used


def music_filters(nar, mus, music, total):
    """Mix looping background music under the narration: set volume, lower it while the narrator
    speaks (optional), fade it out at the end. Output label [aout], exactly as long as the video."""
    fmt = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo"
    vol = max(0.0, min(100.0, float(music["volume"]))) / 100
    fade = max(0.0, min(float(music["fade_out"]), total))
    parts = [f"[{nar}:a]{fmt},asplit=2[nar][key]" if music["duck"] else f"[{nar}:a]{fmt}[nar]",
             f"[{mus}:a]{fmt},volume={vol:.3f}[m0]"]
    last = "m0"
    if music["duck"]:
        parts.append(f"[m0][key]sidechaincompress=threshold=0.03:ratio=4:attack=30:release=600[m1]")
        last = "m1"
    if fade > 0:
        parts.append(f"[{last}]afade=t=out:st={total - fade:.3f}:d={fade:.3f}[m2]")
        last = "m2"
    parts.append(f"[nar][{last}]amix=inputs=2:duration=first:normalize=0[aout]")
    return parts


def render_blank(frames, width, height, fps, preview, job):
    """A black clip for a scene that has no image yet, so the video can be exported anyway."""
    key = hashlib.sha1(json.dumps([SEGMENT_VERSION, "blank", frames, width, height, fps, preview]).encode())
    out = SEGMENT_DIR / f"{key.hexdigest()[:24]}.mp4"
    if out.exists():
        out.touch()
        return out
    tmp = out.with_name(out.stem + ".part.mp4")
    try:
        run_ffmpeg(["-f", "lavfi", "-i", f"color=c=black:s={width}x{height}:r={fps}",
                    "-frames:v", str(frames), "-an", "-c:v", "libx264", "-preset", "veryfast",
                    "-pix_fmt", "yuv420p", "-color_range", "tv", str(tmp)], job)
        tmp.replace(out)
    finally:
        tmp.unlink(missing_ok=True)
    return out


# ---- joining scene clips ---------------------------------------------------------------------
# Every input clip gets its own H.264 decoder; dozens of 1080p decoders open at once run out of
# memory ("Could not allocate memory"), so long projects are joined in batches first.
MAX_JOIN_INPUTS = 12


def join_filters(starts, d, kind, fps):
    """Filter graph joining inputs 0..n-1, where input i begins starts[i] frames into the result."""
    n = len(starts)
    parts = [f"[{i}:v]settb=AVTB,setpts=PTS-STARTPTS[v{i}]" for i in range(n)]
    if n == 1:
        return parts, "v0"
    if d == 0:
        parts.append("".join(f"[v{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=0[vc]")
        return parts, "vc"
    last = "v0"
    for i in range(1, n):
        parts.append(f"[{last}][v{i}]xfade=transition={kind}:duration={d / fps:.6f}:"
                     f"offset={(starts[i] - starts[0]) / fps:.6f}[x{i}]")
        last = f"x{i}"
    return parts, last


def join_in_batches(clips, starts, d, kind, fps, work, job, preview):
    """Join clips into near-lossless parts of at most MAX_JOIN_INPUTS until few enough remain."""
    rnd = 0
    while len(clips) > MAX_JOIN_INPUTS:
        rnd += 1
        new_clips, new_starts = [], []
        groups = list(range(0, len(clips), MAX_JOIN_INPUTS))
        for g, a in enumerate(groups):
            if job.cancelled():
                raise Cancelled()
            cl, st = clips[a:a + MAX_JOIN_INPUTS], starts[a:a + MAX_JOIN_INPUTS]
            if len(cl) == 1:
                new_clips.append(cl[0])
                new_starts.append(st[0])
                continue
            job.update(f"Joining scenes {a + 1}–{a + len(cl)}", 0.6)
            parts, last = join_filters(st, d, kind, fps)
            out = work / f"part{rnd}_{g}.mp4"
            args = []
            for clip in cl:
                args += ["-threads", "2", "-i", str(clip)]
            run_ffmpeg(args + ["-filter_complex", ";".join(parts), "-map", f"[{last}]", "-an",
                               "-c:v", "libx264", "-preset", "ultrafast" if preview else "veryfast",
                               "-crf", "18" if preview else "8", "-pix_fmt", "yuv420p",
                               "-color_range", "tv", "-r", str(fps), str(out)], job)
            new_clips.append(out)
            new_starts.append(st[0])
        clips, starts = new_clips, new_starts
    return clips, starts


# ---- full render -----------------------------------------------------------------------------
def render(project, narrator, job, preview):
    """Render the project. Preview = half resolution, fast encode, same timeline."""
    if not CONFIG.get("ffmpeg"):
        raise RenderError("FFmpeg was not found. Install it or set 'ffmpeg' in config.json.")
    validate(project)
    s = merged_settings(project)
    narration = narrate(project, narrator, job, (0.0, 0.25))
    tl = build_timeline(project, narration)
    fps = tl["fps"]
    width, height = parse_resolution(s["export"]["resolution"])
    if preview:
        width, height = width // 2, height // 2
        width, height = width - width % 2, height - height % 2
    motions = resolve_motions(project)
    work = JOBS_DIR / job.id
    work.mkdir(parents=True, exist_ok=True)
    final_tmp = None
    try:
        sf.write(str(work / "narration.wav"), tl["track"], SAMPLE_RATE)
        subs, wm = s["subtitles"], s["watermark"]
        title = s["title"]
        burn = subs["enabled"] or (wm["enabled"] and wm["text"].strip()) or title_has_text(title)
        if burn:
            write_ass(work / "subs.ass", tl["events"] if subs["enabled"] else [], subs, width, height,
                      watermark=wm, duration=tl["total"], title=title)

        d = tl["d_frames"]
        clips, used, n = [], [], len(tl["scenes"])
        for i, sc in enumerate(tl["scenes"]):
            if job.cancelled():
                raise Cancelled()
            motion, random_pick, variant = motions[i]
            job.update(f"Rendering scene {i + 1} of {n} ({motion.replace('_', ' ')})",
                       0.25 + 0.35 * i / n)
            frames = sc["frames"] + (d if i > 0 else 0)
            shots = [frames]
            # Real extra shots (other camera angles of the same moment) always play; punch-in crops only
            # when that option is on and the scene has no real ones.
            extra = [x.get("image") for x in (project["scenes"][i].get("shots") or [])
                     if isinstance(x, dict) and x.get("image") and Path(x["image"]).is_file()]
            if extra or (s["motion"].get("cuts") and motion != "static"):
                from . import cuts
                clip_start = sc["start"] - (d / fps if i > 0 else 0)
                caps = [round((ev["start"] - clip_start) * fps) for ev in tl["events"] if ev["scene"] == i]
                shots = cuts.plan(frames, fps, d if i > 0 else 0, caps, 1 + len(extra) if extra else None)
            clip, actual = render_scene(project["scenes"][i]["image"], motion, frames, width,
                                        height, fps, s["motion"]["fit"], s["motion"]["intensity"],
                                        preview, job, random_pick, variant, shots, extra)
            clips.append(clip)
            used.append(actual)

        kind = "fadeblack" if s["transition"]["type"] == "fadeblack" else "fade"
        # Frame where each clip begins in the finished video (later clips start d frames early to overlap).
        starts = [0] + [sc["start_frame"] - d for sc in tl["scenes"][1:]]
        clips, starts = join_in_batches(clips, starts, d, kind, fps, work, job, preview)
        n = len(clips)

        args = []
        for clip in clips:
            args += ["-threads", "2", "-i", str(clip)]
        args += ["-i", "narration.wav"]
        music = s["music"]
        use_music = music["enabled"] and music["file"] and float(music["volume"]) > 0
        if use_music:
            args += ["-stream_loop", "-1", "-i", str(music["file"])]      # loops for the whole video
        parts, last = join_filters(starts, d, kind, fps)
        sub_filter = "ass=subs.ass," if burn else ""
        parts.append(f"[{last}]{sub_filter}scale=out_range=tv,format=yuv420p[out]")  # JPGs are full-range; output standard TV range
        audio_map = f"{n}:a"
        if use_music:
            parts += music_filters(n, n + 1, music, tl["total"])
            audio_map = "[aout]"
        if preview:
            preset, crf = "ultrafast", 26
        else:
            preset, crf = QUALITY.get(s["export"]["quality"], QUALITY["high"])
        enc = ["-filter_complex", ";".join(parts), "-map", "[out]", "-map", audio_map,
               "-c:v", "libx264", "-preset", preset, "-crf", str(crf), "-profile:v", "high",
               "-pix_fmt", "yuv420p", "-color_range", "tv", "-r", str(fps), "-c:a", "aac", "-b:a", "192k",
               "-ar", "48000", "-ac", "2", "-t", f"{tl['total']:.6f}", "-movflags", "+faststart"]

        if preview:
            for old in PREVIEW_DIR.glob("preview_*.mp4"):
                old.unlink(missing_ok=True)
            final = PREVIEW_DIR / f"preview_{job.id}.mp4"
        else:
            out_dir = Path(s["export"]["output_dir"] or EXPORTS_DIR)
            out_dir.mkdir(parents=True, exist_ok=True)
            base = _safe_name(s["export"]["filename"] or project.get("name") or "StoryCraft")
            final = out_dir / f"{base}.mp4"
            k = 2
            while final.exists():
                final = out_dir / f"{base} ({k}).mp4"
                k += 1
        final_tmp = final.with_name(final.stem + ".partial.mp4")
        job.update("Assembling video, transitions and subtitles", 0.6)
        run_ffmpeg(args + enc + [str(final_tmp)], job, cwd=str(work), duration=tl["total"],
                   on_progress=lambda f: job.update(f"Assembling video: {int(f * 100)}%",
                                                    0.6 + 0.4 * f))
        final_tmp.replace(final)
        final_tmp = None
        return {"path": str(final), "duration": round(tl["total"], 3), "width": width,
                "height": height, "scenes": scene_summary(tl), "motions": used}
    finally:
        if final_tmp is not None:
            Path(final_tmp).unlink(missing_ok=True)
        shutil.rmtree(work, ignore_errors=True)


RESOLUTIONS = {"1080x1920", "720x1280", "1920x1080", "1280x720"}


def parse_resolution(value):
    """'1920x1080' -> (1920, 1080). Unknown values fall back to vertical 1080x1920."""
    value = value if value in RESOLUTIONS else "1080x1920"
    w, h = value.split("x")
    return int(w), int(h)


def scene_summary(tl):
    return [{"id": sc["id"], "duration": round(sc["duration"], 3), "speech": round(sc["speech"], 3),
             "start": round(sc["start"], 3), "audio_url": sc["audio_url"],
             "captions": [{"start": round(c["start"], 3), "end": round(c["end"], 3), "text": c["text"]}
                          for c in sc["captions"]]} for sc in tl["scenes"]]


def _safe_name(name):
    cleaned = "".join(ch for ch in name if ch not in '<>:"/\\|?*').strip().rstrip(".")
    return cleaned or "StoryCraft"


SEGMENT_CACHE_MB = 300
SEGMENT_MAX_AGE_DAYS = 7


def trim_segments(max_mb=SEGMENT_CACHE_MB, max_age_days=SEGMENT_MAX_AGE_DAYS):
    """Keep the clip cache small: drop clips older than a week, then the least recently used ones
    until the cache is under max_mb. Clips used in the last 10 minutes (the current render) stay."""
    now = time.time()
    files = []
    for f in SEGMENT_DIR.glob("*.mp4"):
        try:
            st = f.stat()
        except OSError:
            continue
        if f.name.endswith(".part.mp4") or st.st_mtime < now - max_age_days * 86400:
            f.unlink(missing_ok=True)
        else:
            files.append((st.st_mtime, st.st_size, f))
    total = sum(size for _, size, _ in files)
    for mtime, size, f in sorted(files):            # oldest use first
        if total <= max_mb * 1024 * 1024 or mtime > now - 600:
            break
        f.unlink(missing_ok=True)
        total -= size


def _dir_size(d, pattern="*"):
    return sum(f.stat().st_size for f in d.glob(pattern) if f.is_file())


def cache_info():
    return {"clips_mb": round(_dir_size(SEGMENT_DIR) / 1048576, 1),
            "previews_mb": round(_dir_size(PREVIEW_DIR) / 1048576, 1),
            "narration_mb": round((_dir_size(AUDIO_DIR) + _dir_size(WORKSPACE / "cache" / "tts")) / 1048576, 1)}


def clear_video_cache():
    """Delete cached clips and old previews (rebuilt automatically). Narration cache is kept."""
    for f in list(SEGMENT_DIR.glob("*.mp4")) + list(PREVIEW_DIR.glob("*.mp4")):
        f.unlink(missing_ok=True)


def cleanup_cache():
    """At startup: trim the clip cache and remove temp folders left by an interrupted render."""
    trim_segments()
    for d in JOBS_DIR.iterdir():
        shutil.rmtree(d, ignore_errors=True)
