"""Scene images with ChatGPT, through the official Codex CLI signed in with your ChatGPT account.

No API key is used: Codex's built-in image generation counts against your ChatGPT plan's Codex
limits. (Same approach as Arkon.) Each image is one isolated, non-interactive `codex exec` run:
read-only sandbox, no user config/rules/session files, shell/patching/apps/web search off, only
`features.image_generation` on, and an environment without API keys.

`codex exec --json` reports the thread id but not the image, so the image is read from the file
Codex saves at <CODEX_HOME>/generated_images/<thread id>/: only that thread's folder, only files
written during this run.
"""
import glob
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from .config import CONFIG, MEDIA_DIR

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
IMAGE_TIMEOUT = 420
ENV_ALLOW = {"PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "USERPROFILE", "HOMEDRIVE",
             "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "USERNAME", "USERDOMAIN",
             "COMPUTERNAME", "PROGRAMDATA", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "LANG",
             "LC_ALL", "TZ", "CODEX_HOME"}
THREAD_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
LIMIT = re.compile(r"usage.?limit|rate.?limit|quota", re.I)


class ImageError(Exception):
    pass


class Cancelled(Exception):
    pass


def find_codex():
    """The native codex.exe: config.json 'codex_command', PATH, the npm package, or the Codex desktop app."""
    configured = CONFIG.get("codex_command")
    if configured and Path(configured).is_file():
        return _native(configured)
    for d in os.environ.get("PATH", "").split(os.pathsep) + [str(Path.home() / ".local" / "bin")]:
        for name in ("codex.exe", "codex.cmd"):
            candidate = Path(d) / name
            if candidate.is_file():
                native = _native(str(candidate))
                if native:
                    return native
    bundled = glob.glob(str(Path.home() / "AppData/Local/OpenAI/Codex/bin/*/codex.exe"))
    bundled.sort(key=os.path.getmtime, reverse=True)
    return bundled[0] if bundled else None


def _native(path):
    if path.lower().endswith((".cmd", ".ps1")):
        # Never run shell wrappers; use the npm package's native binary.
        bins = glob.glob(str(Path(path).parent / "node_modules/@openai/codex*/vendor/*/codex/codex.exe"))
        return bins[0] if bins else None
    return path


def _env():
    env = {k: v for k, v in os.environ.items() if k.upper() in ENV_ALLOW}   # no API keys reach Codex
    return env


def _run(exe, args, stdin="", timeout=30):
    p = subprocess.run([exe, *args], input=stdin, capture_output=True, text=True, encoding="utf-8",
                       errors="replace", timeout=timeout, env=_env(), creationflags=NO_WINDOW)
    return p.returncode, p.stdout, p.stderr


_status_cache = {"at": 0.0, "value": None}


def status(force=False):
    """Is image generation available? No model request is made (free to call)."""
    if not force and _status_cache["value"] and time.time() - _status_cache["at"] < 60:
        return _status_cache["value"]
    exe = find_codex()
    result = {"ready": False, "version": None, "message": "", "codex": exe}
    try:
        if not exe:
            result["message"] = ("Codex was not found. Install the ChatGPT Codex app (or `npm i -g @openai/codex`), "
                                 "then sign in with your ChatGPT account.")
            return result
        code, out, _ = _run(exe, ["--version"])
        m = re.search(r"(\d+\.\d+\.\d+)", out)
        if code != 0 or not m:
            result["message"] = "Codex could not report its version."
            return result
        result["version"] = m.group(1)
        _, help_out, _ = _run(exe, ["exec", "--help"])
        if "--ignore-user-config" not in help_out or "--ephemeral" not in help_out:
            result["message"] = "Update Codex: this version does not support isolated runs."
            return result
        code, out, err = _run(exe, ["login", "status"])
        if code != 0:
            result["message"] = "Codex is not signed in. Open a terminal and run:  codex login  (choose Sign in with ChatGPT)."
            return result
        if "chatgpt" not in (out + " " + err).lower():
            result["message"] = "Codex is signed in with an API key. Run  codex logout  then  codex login  and choose ChatGPT."
            return result
        _, feats, _ = _run(exe, ["features", "list", "-c", "features.image_generation=true"])
        fm = re.search(r"^image_generation\s+(.+?)\s+(true|false)\s*$", feats, re.M)
        if not fm or fm.group(1).strip() == "removed" or fm.group(2) != "true":
            result["message"] = "This Codex version doesn't offer image generation. Update Codex, then check again."
            return result
        result.update(ready=True, message=f"Codex {result['version']} · signed in with ChatGPT · image generation available")
        return result
    except (OSError, subprocess.SubprocessError) as e:
        result["message"] = f"Codex could not be started: {e}"
        return result
    finally:
        _status_cache.update(at=time.time(), value=result)


_models_cache = {"at": 0.0, "value": None}


def models(force=False):
    """The models this Codex offers (from `codex debug models`; no model request, no usage).
    Returns [{"slug", "name"}] best first; the first one is what Codex uses by default."""
    if not force and _models_cache["value"] is not None and time.time() - _models_cache["at"] < 600:
        return _models_cache["value"]
    exe = find_codex()
    result = []
    if exe:
        for extra in ([], ["--bundled"]):                   # live catalog first, built-in list as fallback
            try:
                code, out, _ = _run(exe, ["debug", "models", *extra], timeout=40)
                data = json.loads(out)
            except (OSError, subprocess.SubprocessError, ValueError):
                continue
            items = data.get("models", data) if isinstance(data, dict) else data
            listed = [m for m in items if isinstance(m, dict) and m.get("slug") and m.get("visibility", "list") == "list"]
            listed.sort(key=lambda m: m.get("priority", 999))
            result = [{"slug": m["slug"], "name": m.get("display_name") or m["slug"]} for m in listed]
            if result:
                break
    _models_cache.update(at=time.time(), value=result)
    return result


def chosen_model():
    """The model picked in Settings, if it's still offered by this Codex; None = Codex default."""
    slug = CONFIG.get("image_model") or ""
    return slug if slug and any(m["slug"] == slug for m in models()) else None


def isolated_args(schema, output, references, image_generation=True):
    args = ["exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check",
            "--sandbox", "read-only", "--json", "--color", "never", "--output-schema", schema,
            "--output-last-message", output,
            "-c", 'approval_policy="never"', "-c", "features.shell_tool=false", "-c", "features.unified_exec=false",
            "-c", "features.apply_patch_freeform=false", "-c", "features.shell_snapshot=false",
            "-c", "features.apps=false", "-c", f"features.image_generation={'true' if image_generation else 'false'}",
            "-c", "features.unbounded_connection_retries=false", "-c", 'web_search="disabled"',
            "-c", "project_doc_max_bytes=0"]
    for ref in references:
        args += ["--image", ref]
    model = chosen_model()
    if model:
        args += ["-m", model]
    return args + ["-"]


def _codex_home():
    return Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")


def _saved_image(thread, started):
    if not thread or not THREAD_ID.match(thread):
        return None
    folder = _codex_home() / "generated_images" / thread
    if not folder.is_dir() or folder.is_symlink():
        return None
    files = [f for f in folder.iterdir() if f.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp")
             and f.is_file() and not f.is_symlink() and f.stat().st_mtime >= started - 5]
    files.sort(key=lambda f: f.stat().st_mtime, reverse=True)
    return files[0] if files else None


BAG_TIMEOUT = 150
_bag_lock = threading.Lock()
# Scan results survive restarts (each scan is a ChatGPT call): key = file|mtime|context.
_SCAN_FILE = Path(__file__).resolve().parent.parent / "workspace" / "cache" / "scans.json"
try:
    _bag_cache = json.loads(_SCAN_FILE.read_text(encoding="utf-8"))
except (OSError, ValueError):
    _bag_cache = {}


def _save_scans():
    try:
        _SCAN_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = _SCAN_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(_bag_cache), encoding="utf-8")
        tmp.replace(_SCAN_FILE)
    except OSError:
        pass


FOCUS_DIR = Path(__file__).resolve().parent.parent / "workspace" / "cache" / "focus"


def _focus_crop(image, box):
    """Cut the main character out of a scene image (with a margin), so a new shot can see how they look
    without the old room behind them. Returns the crop's path, or "" when the box is unusable."""
    try:
        x0, y0, x1, y1 = (float(box[k]) for k in ("x0", "y0", "x1", "y1"))
    except (TypeError, KeyError, ValueError):
        return ""
    x0, x1 = sorted((min(max(x0, 0.0), 1.0), min(max(x1, 0.0), 1.0)))
    y0, y1 = sorted((min(max(y0, 0.0), 1.0), min(max(y1, 0.0), 1.0)))
    if x1 - x0 < 0.04 or y1 - y0 < 0.06 or (x1 - x0) * (y1 - y0) > 0.6:
        return ""
    mx, my = (x1 - x0) * 0.12, (y1 - y0) * 0.08
    x0, x1, y0, y1 = max(0.0, x0 - mx), min(1.0, x1 + mx), max(0.0, y0 - my), min(1.0, y1 + my)
    FOCUS_DIR.mkdir(parents=True, exist_ok=True)
    tag = hashlib.sha1(f"{image}|{image.stat().st_mtime}|{x0:.3f}{y0:.3f}{x1:.3f}{y1:.3f}".encode()).hexdigest()[:16]
    out = FOCUS_DIR / f"focus_{tag}.png"
    if not out.is_file():
        vf = f"crop=trunc(iw*{x1 - x0:.4f}):trunc(ih*{y1 - y0:.4f}):trunc(iw*{x0:.4f}):trunc(ih*{y0:.4f})"
        r = subprocess.run([CONFIG["ffmpeg"], "-y", "-v", "error", "-i", str(image), "-vf", vf, "-frames:v", "1", str(out)],
                           capture_output=True, text=True, creationflags=NO_WINDOW)
        if r.returncode != 0 or not out.is_file():
            return ""
    return str(out)


SKIN_BOX_HELP = (" Also fill 'skin_box' with a small box (fractions 0-1 of the image width/height: x0, y0, x1, y1) "
                 "lying completely on BARE FACE SKIN of the largest drawing of the character — a cheek or forehead "
                 "area, with no outline, eye, mouth, hair, blush or shadow inside it. If no skin is visible, give a "
                 "box of zeros.")


def _skin_hex(image, box):
    """Average color of a skin patch of a sheet (center half of the box, to stay off outlines) -> '#rrggbb' or ''."""
    try:
        x0, y0, x1, y1 = (float(box[k]) for k in ("x0", "y0", "x1", "y1"))
    except (TypeError, KeyError, ValueError):
        return ""
    x0, x1 = sorted((min(max(x0, 0.0), 1.0), min(max(x1, 0.0), 1.0)))
    y0, y1 = sorted((min(max(y0, 0.0), 1.0), min(max(y1, 0.0), 1.0)))
    if x1 - x0 < 0.004 or y1 - y0 < 0.004 or (x1 - x0) * (y1 - y0) > 0.05:
        return ""
    cx, cy, w, h = (x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2
    vf = (f"crop=max(1\\,trunc(iw*{w:.4f})):max(1\\,trunc(ih*{h:.4f})):trunc(iw*{cx - w / 2:.4f}):trunc(ih*{cy - h / 2:.4f}),"
          "scale=1:1:flags=area")
    r = subprocess.run([CONFIG["ffmpeg"], "-v", "error", "-i", str(image), "-vf", vf, "-frames:v", "1", "-f", "rawvideo",
                        "-pix_fmt", "rgb24", "-"], capture_output=True, creationflags=NO_WINDOW)
    if r.returncode != 0 or len(r.stdout) < 3:
        return ""
    rr, gg, bb = r.stdout[:3]
    if max(rr, gg, bb) < 60:          # landed on an outline or hair
        return ""
    return f"#{rr:02x}{gg:02x}{bb:02x}"


def _skin_words(hexcode):
    """Plain words for a measured skin color, so 'pale cream' is never drawn as peach or tan."""
    import colorsys
    rr, gg, bb = (int(hexcode[i:i + 2], 16) / 255 for i in (1, 3, 5))
    h, l, s = colorsys.rgb_to_hls(rr, gg, bb)
    sat = (max(rr, gg, bb) - min(rr, gg, bb))
    if sat < 0.06 and l > 0.9:
        words = "pure white, like paper"
    elif sat < 0.06:
        words = "grey"
    elif l > 0.88:
        words = "very pale cream with only a faint pink tint — almost white"
    elif l > 0.8:
        words = "pale cream-pink"
    elif l > 0.65:
        words = "light warm beige"
    else:
        words = "medium to dark"
    warn = " — NOT peach, NOT tan, NOT orange or salmon, never warmer or darker than this" if l > 0.8 and sat >= 0.06 else ""
    return f"SKIN COLOR measured from the sheet: exactly {hexcode.upper()} ({words}){warn}."


GROUP_LOOK_PROMPT = (
    "The attached image is a reference sheet for a GROUP of people{name}: many different individuals who share the "
    "same design and outfit (for example every student of one school in its uniform). Fill 'look' with 3 to 5 plain "
    "sentences telling an artist what EVERY member of this group must share, facts only: their age (e.g. 'high-school "
    "students, about 15 to 17 years old'); SKIN COLOR (exact and literal — compare it with white paper; never say peach "
    "or tan unless the skin is clearly orange or brown); face design (eye style and size, nose or "
    "none) and how expressions are drawn; the outfit in full detail, separately for each variant the sheet shows (e.g. "
    "boys: …; girls: …) with exact colors, badges, socks, shoes and optional pieces like a vest; then what VARIES "
    "between members (hair styles and colors, glasses, hair clips, build). Do not describe one fixed expression. No "
    "art-style words, no story. Do not generate images, run commands, read or write files, or browse. Reply only "
    "with the JSON.")


def describe_sheet(image, name="", group=False):
    """Read a character sheet once and write down exactly how the character looks (skin color first), so prompts
    can say it in words — with several sheets attached, ChatGPT otherwise mixes their skin colors and faces.
    Returns {"look": "..."}; cached per file + mtime in the same scan cache."""
    p = Path(image)
    if not p.is_file():
        return {"look": ""}
    key = f"look4{'g' if group else ''}|{p}|{p.stat().st_mtime}"   # look4: + skin color measured from the pixels
    with _bag_lock:
        if key in _bag_cache:
            return _bag_cache[key]
    st = status()
    if not st["ready"]:
        raise ImageError(st["message"])
    work = Path(tempfile.mkdtemp(prefix="storycraft-look-"))
    try:
        schema, output = work / "schema.json", work / "result.json"
        box = {"type": "object", "additionalProperties": False, "required": ["x0", "y0", "x1", "y1"],
               "properties": {k: {"type": "number"} for k in ("x0", "y0", "x1", "y1")}}
        schema.write_text(json.dumps({"type": "object", "additionalProperties": False, "required": ["look", "skin_box"],
                                      "properties": {"look": {"type": "string"}, "skin_box": box}}))
        prompt = GROUP_LOOK_PROMPT.format(name=f' called "{name}"' if name else "") if group else (
                  "The attached image is the character reference sheet" + (f' of "{name}"' if name else "") + ". "
                  "Fill 'look' with 2 to 4 plain sentences telling an artist exactly how to draw this character, facts "
                  "only, in this order: AGE first — the age this character is meant to be, judged from their clothes, "
                  "uniform and role (e.g. 'a high-school student, about 16 years old', 'an adult man in his 30s'), "
                  "never 'a child' unless they clearly are one; SKIN COLOR (be exact and literal — compare it with white "
                  "paper: most characters in this series have very pale skin; e.g. 'pure white skin like paper', 'very pale "
                  "cream skin, almost white', 'pale grey skin with dark veins'; never say peach or tan unless the skin is "
                  "clearly orange or brown); face DESIGN only — eye style and size (e.g. 'two small "
                  "black oval eyes, no highlights'), nose or no nose — and how the sheet's expression drawings show "
                  "feelings (e.g. 'expressions use simple short eyebrow lines and small mouth shapes'). Do NOT describe "
                  "one fixed expression (no 'smiling', 'neutral face', 'no eyebrows'): the expression changes every "
                  "scene. Then head shape; hair (color, style); clothes with colors and "
                  "details (badges, logos, pockets, rolled sleeves); accessories (hat, watch, radio, holster, glasses); "
                  "body build and height for someone of that age (the series draws everyone with big round heads — "
                  "that is the style, not a sign of being small or young, so don't call them short or childlike for "
                  "it). No art-style words, no story. Do not generate images, run commands, read or "
                  "write files, or browse. Reply only with the JSON.")
        prompt += SKIN_BOX_HELP
        proc = subprocess.run([st["codex"], *isolated_args(str(schema), str(output), [str(p)], image_generation=False)],
                              input=prompt, capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=BAG_TIMEOUT, cwd=str(work), env=_env(), creationflags=NO_WINDOW)
        if proc.returncode != 0:
            if LIMIT.search(proc.stdout + proc.stderr):
                raise ImageError("Your ChatGPT limit for Codex has been reached. Try again after it resets.")
            raise ImageError("Codex could not read the character sheet.")
        try:
            reply = json.loads(output.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise ImageError("Codex gave no answer when reading the character sheet.")
        look = str(reply.get("look") or "").strip()[:900]
        skin = _skin_hex(p, reply.get("skin_box"))
        if skin:
            look = f"{_skin_words(skin)} {look}"
        result = {"look": look, "skin": skin}
        with _bag_lock:
            _bag_cache[key] = result
            _save_scans()
        return result
    except subprocess.TimeoutExpired:
        raise ImageError("Reading the character sheet took too long.")
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _read_rgb(path):
    """Decode an image to an (h, w, 3) uint8 array with ffmpeg."""
    import numpy as np
    probe = subprocess.run([CONFIG["ffmpeg"], "-hide_banner", "-i", str(path)], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", creationflags=NO_WINDOW)
    m = re.search(r"Video:.*?(\d{2,5})x(\d{2,5})", probe.stderr)
    if not m:
        return None
    w, h = int(m.group(1)), int(m.group(2))
    r = subprocess.run([CONFIG["ffmpeg"], "-v", "error", "-i", str(path), "-frames:v", "1", "-f", "rawvideo",
                        "-pix_fmt", "rgb24", "-"], capture_output=True, creationflags=NO_WINDOW)
    if r.returncode != 0 or len(r.stdout) < w * h * 3:
        return None
    return np.frombuffer(r.stdout[:w * h * 3], dtype=np.uint8).reshape(h, w, 3).copy()


def _write_png(arr, path):
    h, w = arr.shape[:2]
    r = subprocess.run([CONFIG["ffmpeg"], "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}",
                        "-i", "-", "-frames:v", "1", str(path)], input=arr.tobytes(), capture_output=True,
                       creationflags=NO_WINDOW)
    return r.returncode == 0 and Path(path).is_file()


def _box_px(box, w, h, grow=0.0):
    try:
        x0, y0, x1, y1 = (float(box[k]) for k in ("x0", "y0", "x1", "y1"))
    except (TypeError, KeyError, ValueError):
        return None
    x0, x1 = sorted((x0, x1))
    y0, y1 = sorted((y0, y1))
    gx, gy = (x1 - x0) * grow, (y1 - y0) * grow
    x0, x1 = max(0.0, x0 - gx), min(1.0, x1 + gx)
    y0, y1 = max(0.0, y0 - gy), min(1.0, y1 + gy)
    X0, X1, Y0, Y1 = int(x0 * w), int(x1 * w), int(y0 * h), int(y1 * h)
    if X1 - X0 < 2 or Y1 - Y0 < 2:
        return None
    return X0, Y0, X1, Y1


def fix_skin(image, people, cancelled=None):
    """Make every character's skin in a generated image the color of their character sheet.
    people: [{"name": "FRIEND_MIA", "hex": "#f0d9d2"}, …] — an entry named "*" is the color for unnamed people
    (e.g. the students sheet). ChatGPT finds each person's face skin and body; the skin pixels inside each body are
    then re-colored (shading kept) from the color it drew to the sheet's measured color. Returns the new image path,
    or the original path when nothing needed changing."""
    import numpy as np
    targets = {}
    for p in people or []:
        hx = str(p.get("hex") or "")
        if re.fullmatch(r"#[0-9a-fA-F]{6}", hx):
            targets[str(p.get("name") or "").strip().upper()] = np.array([int(hx[i:i + 2], 16) for i in (1, 3, 5)], float)
    src = Path(image)
    if not targets or not src.is_file():
        return str(src)
    st = status()
    if not st["ready"]:
        return str(src)
    named = [n for n in targets if n != "*"]
    work = Path(tempfile.mkdtemp(prefix="storycraft-skin-"))
    try:
        schema, output = work / "schema.json", work / "result.json"
        box = {"type": "object", "additionalProperties": False, "required": ["x0", "y0", "x1", "y1"],
               "properties": {k: {"type": "number"} for k in ("x0", "y0", "x1", "y1")}}
        schema.write_text(json.dumps({"type": "object", "additionalProperties": False, "required": ["people"],
                                      "properties": {"people": {"type": "array", "items": {
                                          "type": "object", "additionalProperties": False,
                                          "required": ["who", "skin_box", "body_box"],
                                          "properties": {"who": {"type": "string"}, "skin_box": box, "body_box": box}}}}}))
        prompt = ("Look at the attached image (no image is generated). For EACH visible person whose face or skin can be "
                  "seen (up to 25, biggest first), give: 'who' — one of these names if it is clearly that character: "
                  f"{', '.join(named) or '(none)'}; otherwise 'other' (an unnamed person) or 'infected' (a zombie or "
                  "infected person); 'skin_box' — a small box lying completely on bare FACE skin (cheek or forehead), "
                  "with no outline, eye, mouth, hair or blush inside; 'body_box' — a box around the whole person. "
                  "Boxes are fractions 0-1 of the image width/height (x0, y0, x1, y1). Do not generate images, run "
                  "commands, read or write files, or browse. Reply only with the JSON.")
        proc = subprocess.run([st["codex"], *isolated_args(str(schema), str(output), [str(src)], image_generation=False)],
                              input=prompt, capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=BAG_TIMEOUT, cwd=str(work), env=_env(), creationflags=NO_WINDOW)
        if proc.returncode != 0 or (cancelled and cancelled()):
            return str(src)
        try:
            found = json.loads(output.read_text(encoding="utf-8")).get("people") or []
        except (OSError, ValueError):
            return str(src)
        img = _read_rgb(src)
        if img is None:
            return str(src)
        h, w = img.shape[:2]
        out = img.astype(float)
        changed = False
        for person in found:
            who = str(person.get("who") or "").strip().upper()
            if who == "INFECTED":
                continue
            target = targets.get(who) if who in targets else targets.get("*")
            sb, bb = _box_px(person.get("skin_box"), w, h), _box_px(person.get("body_box"), w, h, grow=0.04)
            if target is None or not sb or not bb:
                continue
            patch_px = img[sb[1]:sb[3], sb[0]:sb[2]].reshape(-1, 3).astype(float)
            drawn = np.median(patch_px, axis=0)
            if drawn.max() < 90 or np.abs(drawn - target).max() < 5:      # landed on a line/hair, or already right
                continue
            X0, Y0, X1, Y1 = bb
            region = img[Y0:Y1, X0:X1].astype(float)
            # Skin pixels = the flat skin tone it drew (cel coloring): full weight within 10 of it, none beyond 24 —
            # the beige uniform shirt is ~45 away, so it is left alone.
            dist = np.sqrt(((region - drawn) ** 2).sum(axis=2))
            wgt = np.clip(1.0 - (dist - 10.0) / 14.0, 0, 1)
            if wgt.sum() < 20:
                continue
            fixed = np.clip(region * (target / np.maximum(drawn, 1.0)), 0, 255)
            out[Y0:Y1, X0:X1] = region * (1 - wgt[..., None]) + fixed * wgt[..., None]
            changed = True
        if not changed:
            return str(src)
        result = np.clip(out + 0.5, 0, 255).astype(np.uint8)
        tmp = work / "fixed.png"
        if not _write_png(result, tmp):
            return str(src)
        data = tmp.read_bytes()
        target_path = MEDIA_DIR / f"gen_{hashlib.sha1(data).hexdigest()[:16]}.png"
        if not target_path.exists():
            target_path.write_bytes(data)
        return str(target_path)
    except subprocess.TimeoutExpired:
        return str(src)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def scan_bags(image, people=(), context=""):
    """Look at one scene image and list who wears or carries a backpack/bag (no image is generated).
    people: [{"name", "description"}] hints so the answer can use the story's names.
    Returns {"people": [{"who", "bag"}]} — empty list = nobody has a bag. Cached per file + mtime."""
    p = Path(image)
    if not p.is_file():
        return {"people": []}
    key = f"{p}|{p.stat().st_mtime}|{(context or '')[:400]}"
    with _bag_lock:
        hit = _bag_cache.get(key)
        if hit and (not hit.get("focus_crop") or Path(hit["focus_crop"]).is_file()):
            return hit
    st = status()
    if not st["ready"]:
        raise ImageError(st["message"])
    work = Path(tempfile.mkdtemp(prefix="storycraft-bags-"))
    try:
        schema, output = work / "schema.json", work / "result.json"
        schema.write_text(json.dumps({
            "type": "object", "additionalProperties": False, "required": ["people", "layout", "focus_box"],
            "properties": {"people": {"type": "array", "items": {
                "type": "object", "additionalProperties": False, "required": ["who", "bag"],
                "properties": {"who": {"type": "string"}, "bag": {"type": "string"}}}},
                "layout": {"type": "string"},
                "focus_box": {"type": "object", "additionalProperties": False, "required": ["x0", "y0", "x1", "y1"],
                              "properties": {k: {"type": "number"} for k in ("x0", "y0", "x1", "y1")}}}}))
        hints = "; ".join(f'"{h.get("name", "").strip()}"' + (f' ({h["description"].strip()})' if h.get("description") else "")
                          for h in people if (h.get("name") or "").strip())
        prompt = ("Look at the attached illustration. List every person in it who is wearing or carrying a backpack, "
                  "rucksack, bag, satchel or duffel. For each, give 'who' (a short way to recognize them: their name if "
                  "they match one of the named characters below, otherwise what they look like — e.g. 'old woman in a "
                  "grey cardigan') and 'bag' (what the bag looks like and how it is worn, e.g. 'dark green backpack on "
                  "both shoulders'). People without a bag are NOT listed. If nobody has one, return an empty list.\n\n"
                  "Also fill 'layout': 3 to 6 plain sentences describing the SPACE so another artist can draw a new shot "
                  "of the same place without changing it. Say: where the camera stands and which way it looks (e.g. "
                  "'from the back of the classroom, looking toward the whiteboard at the front'); where the windows, "
                  "doors and the main wall or board are relative to that view (left, right, ahead, behind the camera); "
                  "which way the furniture faces (e.g. 'rows of desks all face the whiteboard'); and for each named "
                  "character and each clearly visible person, where they are and which way they face, both in the room "
                  "and relative to the camera (e.g. 'the boy in the green beanie sits at the front-left desk by the "
                  "window, facing the whiteboard, his back to the camera, the window on his left'). Facts only, no style.\n\n"
                  "Also fill 'focus_box': the box around the MAIN CHARACTER (the story's 'you' / narrator, described in "
                  "the scene text below; otherwise the person the picture is about), from the top of their head or hat "
                  "down to their waist, as fractions of the image width and height (x0,y0 = top-left, x1,y1 = "
                  "bottom-right, each between 0 and 1). "
                  "Do not generate images, run commands, read or write files, or browse. Reply only with the JSON."
                  + (f"\n\nNamed characters in this story: {hints}." if hints else "")
                  + (f"\n\nWhat this scene shows (for knowing who the main character is): {context.strip()[:900]}"
                     if (context or "").strip() else ""))
        proc = subprocess.run([st["codex"], *isolated_args(str(schema), str(output), [str(p)], image_generation=False)],
                              input=prompt, capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=BAG_TIMEOUT, cwd=str(work), env=_env(), creationflags=NO_WINDOW)
        if proc.returncode != 0:
            text = proc.stdout + proc.stderr
            if LIMIT.search(text):
                raise ImageError("Your ChatGPT limit for Codex has been reached. Try again after it resets.")
            raise ImageError("Codex could not check the previous image for backpacks.")
        try:
            reply = json.loads(output.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise ImageError("Codex gave no answer when checking the previous image for backpacks.")
        found = [{"who": str(x.get("who", "")).strip()[:120], "bag": str(x.get("bag", "")).strip()[:160]}
                 for x in reply.get("people", []) if isinstance(x, dict) and str(x.get("who", "")).strip()]
        result = {"people": found, "layout": str(reply.get("layout") or "").strip()[:1200],
                  "focus_crop": _focus_crop(p, reply.get("focus_box"))}
        with _bag_lock:
            _bag_cache[key] = result
            _save_scans()
        return result
    except subprocess.TimeoutExpired:
        raise ImageError("Checking the previous image for backpacks took too long.")
    finally:
        shutil.rmtree(work, ignore_errors=True)


def generate(prompt, landscape, references=(), cancelled=None, on_progress=None):
    """Generate one image. Returns the path of a copy in StoryCraft's media folder."""
    st = status()
    if not st["ready"]:
        raise ImageError(st["message"])
    exe = st["codex"]
    # 1672x941 is the exact 16:9 size Codex's image tool produces (1536x1024 would be 3:2, not 16:9).
    size = "1672x941 (16:9 landscape)" if landscape else "941x1672 (9:16 portrait)"
    # The image tool rejects requests with more than five reference images.
    refs = [str(Path(r)) for r in references if r and Path(r).is_file()][:5]
    work = Path(tempfile.mkdtemp(prefix="storycraft-img-"))
    try:
        schema, output = work / "schema.json", work / "result.json"
        schema.write_text(json.dumps({"type": "object", "additionalProperties": False, "required": ["generated", "problem"],
                                      "properties": {"generated": {"type": "boolean"}, "problem": {"type": ["string", "null"]}}}))
        ref_note = (" Images are attached as references; the request below explains what each one shows, in order."
                    if refs else "")
        instructions = (f"Use your image generation tool exactly once to create the image described below at {size}."
                        f"{ref_note} Do not run commands, read or write files, or browse. If the request cannot be "
                        "generated (for example a safety refusal), do not generate anything else instead. Then reply "
                        'only with JSON: {"generated": true, "problem": null} after generating, or '
                        '{"generated": false, "problem": "<short reason>"}.')
        started = time.time()
        proc = subprocess.Popen([exe, *isolated_args(str(schema), str(output), refs)], cwd=str(work),
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                encoding="utf-8", errors="replace", env=_env(), creationflags=NO_WINDOW)
        proc.stdin.write(instructions + "\n\n" + prompt)
        proc.stdin.close()
        thread, limit, errors, failure = None, False, [], ""
        reader = threading.Thread(target=lambda: errors.extend(proc.stderr.readlines()), daemon=True)
        reader.start()
        watchdog = threading.Timer(IMAGE_TIMEOUT, proc.kill)
        watchdog.start()

        def stop_if_cancelled():
            while proc.poll() is None:
                if cancelled and cancelled():
                    proc.kill()
                    return
                time.sleep(0.3)
        threading.Thread(target=stop_if_cancelled, daemon=True).start()
        try:
            for line in proc.stdout:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                kind = event.get("type", "")
                if kind == "thread.started" and isinstance(event.get("thread_id"), str):
                    thread = event["thread_id"]
                    if on_progress:
                        on_progress("Generating image with ChatGPT…")
                elif kind in ("turn.failed", "error"):
                    limit = limit or bool(LIMIT.search(json.dumps(event)))
                    # Codex reports the real reason here (stderr only says "Reading prompt from stdin...").
                    err = event.get("error")
                    msg = err.get("message") if isinstance(err, dict) else event.get("message")
                    if isinstance(msg, str) and msg.strip():
                        failure = msg.strip()
            proc.wait()
        finally:
            watchdog.cancel()
        reader.join(timeout=5)
        if cancelled and cancelled():
            raise Cancelled()
        if time.time() - started >= IMAGE_TIMEOUT - 1:
            raise ImageError("Image generation took too long and was stopped. Try again.")
        text = "".join(errors) + "\n" + failure
        if proc.returncode != 0:
            if limit or LIMIT.search(text):
                raise ImageError("Your ChatGPT image limit for Codex has been reached. Try again after it resets.")
            if re.search(r"not logged in|unauthoriz|authentication|401", text, re.I):
                raise ImageError("Codex needs sign-in. Run  codex login  and choose ChatGPT.")
            reason = failure or next((l.strip() for l in reversed(errors) if l.strip() and "reading prompt from stdin" not in l.lower()), "")
            raise ImageError("Codex could not generate the image. " + (reason[:400] or "No reason was given; try again."))
        try:
            reply = json.loads(output.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            reply = {}
        if reply.get("generated") is False:
            raise ImageError("ChatGPT did not generate the image" + (f": {reply['problem'][:300]}" if reply.get("problem") else "."))
        saved = _saved_image(thread, started)
        if not saved:
            raise ImageError("Codex finished but no image file was found for this run. Update Codex and try again.")
        if saved.stat().st_size > 40 * 1024 * 1024:
            raise ImageError("The generated image file is too large.")
        data = saved.read_bytes()
        target = MEDIA_DIR / f"gen_{hashlib.sha1(data).hexdigest()[:16]}{saved.suffix.lower()}"
        if not target.exists():
            target.write_bytes(data)
        return str(target)
    finally:
        shutil.rmtree(work, ignore_errors=True)
