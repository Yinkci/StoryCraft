"use strict";
/* StoryCraft — browser UI. All heavy lifting (Kokoro, FFmpeg) happens in the local Python server. */

const $ = (sel, el = document) => el.querySelector(sel);
const clone = (o) => JSON.parse(JSON.stringify(o));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)).slice(0, 12);
const imgUrl = (path) => `/api/image?path=${encodeURIComponent(path)}`;
const fmtSec = (s) => (s >= 60 ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}` : `${s.toFixed(1)} s`);
const naturalSort = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });

const MOTION_LABELS = {
  auto: "Match the scene (recommended)", random: "Random calm move", static: "Static",
  zoom_in: "Zoom in", zoom_out: "Zoom out / reveal", push_in: "Push in (tension)",
  pan_left: "Pan left", pan_right: "Pan right", pan_up: "Tilt up", pan_down: "Tilt down",
  drift: "Diagonal drift", shake: "Impact shake",
};

async function api(url, body) {
  const opts = body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  };
  const res = await fetch(url, opts);
  if (!res.ok) {
    let msg = res.statusText;
    try { const j = await res.json(); msg = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail); } catch { /* keep */ }
    throw new Error(msg);
  }
  return res.json();
}

async function uploadFiles(files) {
  const list = [...files].filter((f) => /\.(png|jpe?g|webp)$/i.test(f.name)).sort(naturalSort);
  if (!list.length) throw new Error("Please choose PNG, JPG or WebP images.");
  const fd = new FormData();
  list.forEach((f) => fd.append("files", f));
  const res = await fetch("/api/upload", { method: "POST", body: fd });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || "Upload failed");
  return res.json();
}

/* ---------------------------------------------------------------- state */
let STATUS = null;
const state = {
  project: null,
  path: null,
  dirty: false,
  narration: {},          // narration signature -> {speech, audio_url, captions}
  preview: { url: null, sig: null },
  job: null,
  jobSnapshot: null,
  missing: new Set(),
};

function newProject() {
  return { name: "New episode", scenes: [], settings: clone(STATUS.defaults) };
}
const S = () => state.project.settings;

function narrationSig(scene, settings = S()) {
  return JSON.stringify([(scene.script || "").trim() || `<silent ${settings.timing.silent_scene ?? 3}>`, settings.voice.voice,
    +settings.voice.speed, +settings.timing.sentence_pause]);
}
function renderSig(project) {
  const p = clone(project);
  delete p.name;
  delete p.settings.export.output_dir;
  delete p.settings.export.filename;
  delete p.settings.export.quality;
  return JSON.stringify(p);
}

/* Same formula as the server: lead-in + speech + pause, rounded up to whole frames. */
function sceneDuration(index) {
  const s = S(), scenes = state.project.scenes, sc = scenes[index];
  const n = state.narration[narrationSig(sc)];
  if (!n) return null;
  const fps = +s.export.fps, last = index === scenes.length - 1;
  const d = s.transition.type === "cut" ? 0 : Math.max(1, Math.round(+s.transition.duration * fps)) / fps;
  let tail = last ? Math.max(0.2, +s.timing.end_hold) : Math.max(0, +s.timing.scene_pause);
  if (!last && d) tail = Math.max(tail, d + 0.15);
  tail += Math.min(30, Math.max(0, +sc.hold || 0));   // per-scene extra seconds before moving on
  return Math.ceil((+s.timing.lead_in + n.speech + tail) * fps - 1e-6) / fps;
}

function markDirty() {
  state.dirty = true;
  $("#dirtyMark").hidden = false;
  scheduleAutosave();
  updatePreviewStale();
}
function markClean() {
  state.dirty = false;
  $("#dirtyMark").hidden = true;
  scheduleAutosave();
}

let autosaveTimer = null;
function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    try {
      localStorage.setItem("storycraft.autosave", JSON.stringify({
        project: state.project, path: state.path, dirty: state.dirty, narration: state.narration,
      }));
    } catch { /* storage unavailable — autosave is only a convenience */ }
  }, 400);
}

/* ---------------------------------------------------------------- scenes UI */
const list = $("#sceneList");

/* ---- multi-select: checkboxes on the cards + a bar with bulk actions ---- */
const bulk_sel = { ids: new Set(), anchor: null };

function toggleChecked(i, on, range) {
  const scenes = state.project.scenes;
  if (range && bulk_sel.anchor !== null && bulk_sel.anchor < scenes.length) {
    const [a, b] = [Math.min(bulk_sel.anchor, i), Math.max(bulk_sel.anchor, i)];
    for (let k = a; k <= b; k++) on ? bulk_sel.ids.add(scenes[k].id) : bulk_sel.ids.delete(scenes[k].id);
  } else {
    on ? bulk_sel.ids.add(scenes[i].id) : bulk_sel.ids.delete(scenes[i].id);
  }
  bulk_sel.anchor = i;
  refreshChecks();
}

function refreshChecks() {
  const ids = new Set(state.project.scenes.map((s) => s.id));
  for (const id of [...bulk_sel.ids]) if (!ids.has(id)) bulk_sel.ids.delete(id);   // forget deleted scenes
  list.querySelectorAll(".scene").forEach((el) => {
    const on = bulk_sel.ids.has(el.dataset.id);
    $(".bulk-check", el).checked = on;
    el.classList.toggle("checked", on);
  });
  const n = bulk_sel.ids.size;
  $("#bulkBar").hidden = n === 0;
  $("#bulkCount").textContent = `${n} selected`;
  const withImage = state.project.scenes.filter((s) => bulk_sel.ids.has(s.id) && s.image).length;
  $("#bulkRemoveImages").disabled = withImage === 0;
  $("#bulkRemoveImages").textContent = `🖼 Remove ${withImage} image${withImage === 1 ? "" : "s"}`;
  $("#bulkDelete").textContent = `🗑 Delete ${n} scene${n === 1 ? "" : "s"}`;
}

$("#bulkSelectAll").addEventListener("click", () => { state.project.scenes.forEach((s) => bulk_sel.ids.add(s.id)); refreshChecks(); });
$("#bulkClear").addEventListener("click", () => { bulk_sel.ids.clear(); bulk_sel.anchor = null; refreshChecks(); });

$("#bulkRemoveImages").addEventListener("click", () => {
  const changed = state.project.scenes.filter((s) => bulk_sel.ids.has(s.id) && s.image)
    .map((s) => ({ s, image: s.image, image_name: s.image_name }));
  if (!changed.length) return;
  changed.forEach(({ s }) => { s.image = ""; s.image_name = ""; });     // files stay in media/, so Undo can restore
  markDirty(); renderScenes(); updateBanner();
  toast(`Removed ${changed.length} image${changed.length === 1 ? "" : "s"}. Narration kept.`, "Undo", () => {
    changed.forEach(({ s, image, image_name }) => Object.assign(s, { image, image_name }));
    markDirty(); renderScenes(); updateBanner();
  }, 15000);
});

$("#bulkDelete").addEventListener("click", async () => {
  const scenes = state.project.scenes;
  const doomed = scenes.map((s, k) => ({ s, k })).filter(({ s }) => bulk_sel.ids.has(s.id));
  if (!doomed.length) return;
  const n = doomed.length;
  if (!(await confirmBox(`Delete ${n} scene${n === 1 ? "" : "s"}?`,
    `${n === 1 ? "This scene" : `These ${n} scenes`} and ${n === 1 ? "its" : "their"} narration will be removed. You can undo this right after.`,
    `Delete ${n} scene${n === 1 ? "" : "s"}`))) return;
  state.project.scenes = scenes.filter((s) => !bulk_sel.ids.has(s.id));
  bulk_sel.ids.clear(); bulk_sel.anchor = null;
  markDirty(); renderScenes();
  toast(`Deleted ${n} scene${n === 1 ? "" : "s"}.`, "Undo", () => {
    doomed.forEach(({ s, k }) => state.project.scenes.splice(Math.min(k, state.project.scenes.length), 0, s));   // back in place
    markDirty(); renderScenes();
  }, 15000);
});

function renderScenes() {
  list.innerHTML = "";
  const scenes = state.project.scenes;
  if (!scenes.length) {
    list.innerHTML = `<div class="empty-state"><h3>Start your episode</h3>
      Drop your numbered scene images below, or use <b>Bulk import</b> to add images and paste all scripts at once.</div>`;
  }
  scenes.forEach((sc, i) => list.appendChild(sceneElement(sc, i)));
  refreshChecks();
  updateTotals();
  updatePoster();
}

function sceneElement(sc, i) {
  const el = $("#sceneTpl").content.firstElementChild.cloneNode(true);
  el.dataset.id = sc.id;
  const check = $(".bulk-check", el);
  check.checked = bulk_sel.ids.has(sc.id);
  el.classList.toggle("checked", check.checked);
  check.addEventListener("click", (e) => toggleChecked(i, check.checked, e.shiftKey));
  el.addEventListener("click", (e) => {
    if (e.target.closest("button, select, .thumb, .handle, .bulk-check")) return;   // buttons keep their own action
    if (state.selected !== i) selectScene(i);
  });
  el.addEventListener("focusin", (e) => { if (e.target.matches("textarea") && state.selected !== i) selectScene(i); });
  $(".num", el).textContent = i + 1;
  const thumb = $(".thumb", el), img = $("img", thumb);
  if (!sc.image) thumb.classList.add("empty");
  else if (state.missing.has(sc.image)) thumb.classList.add("missing");
  else {
    img.src = imgUrl(sc.image);
    img.onerror = () => { state.missing.add(sc.image); thumb.classList.add("missing"); updateBanner(); };
  }
  // Extra camera shots of this scene, small under the main picture; click one to open it.
  const strip = $(".shot-strip", el);
  extraShots(sc).forEach((shot, n) => {
    if (!shot.image || state.missing.has(shot.image)) return;
    const wrap = document.createElement("span");
    wrap.className = "shot-mini";
    const s = document.createElement("img");
    s.src = imgUrl(shot.image); s.alt = ""; s.title = `Shot ${n + 2} — click to open`;
    s.addEventListener("click", (e) => { e.stopPropagation(); openImageModal(i); selectShot(n + 1); });
    // Remove a shot right here, without opening the image window.
    const rm = document.createElement("button");
    rm.type = "button"; rm.className = "shot-mini-remove"; rm.textContent = "✕"; rm.title = `Remove shot ${n + 2}`;
    rm.addEventListener("click", (e) => {
      e.stopPropagation();
      const before = extraShots(sc).slice();
      sc.shots = before.filter((x) => x !== shot);
      markDirty(); renderScenes();
      toast(`Shot ${n + 2} of scene ${i + 1} removed.`, "Undo", () => { sc.shots = before; markDirty(); renderScenes(); }, 8000);
    });
    wrap.append(s, rm);
    strip.appendChild(wrap);
  });
  strip.hidden = !strip.children.length;
  $(".filename", el).textContent = sc.image_name || (sc.image ? sc.image.split(/[\\/]/).pop() : "No image yet");
  const ta = $(".script", el), visualBox = $(".visual", el), charsBox = $(".chars", el);
  ta.value = sc.script || "";
  visualBox.value = sc.visual || "";
  charsBox.value = sc.characters || "";
  const notes = $(".scene-notes", el);
  notes.open = !!((sc.visual || "").trim() || (sc.characters || "").trim());
  const notesSummary = () => {
    const bits = [(sc.characters || "").trim(), (sc.visual || "").trim() ? "visual" : ""].filter(Boolean);
    $(".notes-preview", el).textContent = bits.length ? bits.join(" · ") : "none";
  };
  notesSummary();
  visualBox.addEventListener("input", () => { sc.visual = visualBox.value; markDirty(); notesSummary(); });
  charsBox.addEventListener("input", () => { sc.characters = charsBox.value; markDirty(); notesSummary(); });
  ta.addEventListener("input", () => {
    sc.script = ta.value;
    if (separateNotes(sc)) {           // pasted "Visual — …" / "Characters — …": keep them out of the narration
      const pos = Math.min(ta.selectionStart, sc.script.length);
      ta.value = sc.script; ta.setSelectionRange(pos, pos);
      visualBox.value = sc.visual || ""; charsBox.value = sc.characters || "";
      notes.open = true; notesSummary();
    }
    markDirty();
    updateSceneInfo(el, sc, i);
    updateTotals();
    if (i === state.selected) updatePoster();
  });

  const motion = $(".motion", el);
  const def = MOTION_LABELS[S().motion.default] || S().motion.default;
  motion.innerHTML = `<option value="default">Default (${def})</option>` +
    STATUS.motions.map((m) => `<option value="${m}">${MOTION_LABELS[m] || m}</option>`).join("");
  motion.value = sc.motion || "default";
  motion.addEventListener("change", () => { sc.motion = motion.value; markDirty(); });

  const hold = $(".hold", el);
  hold.value = +sc.hold || 0;
  hold.classList.toggle("on", +sc.hold > 0);
  hold.addEventListener("input", () => {
    const v = Math.min(30, Math.max(0, parseFloat(hold.value) || 0));
    sc.hold = v || undefined;
    hold.classList.toggle("on", v > 0);
    markDirty();
    updateSceneInfo(el, sc, i);
    updateTotals();
  });

  thumb.addEventListener("click", () => pickReplacement(sc.id));
  $(".thumb-remove", thumb).addEventListener("click", (e) => {
    e.stopPropagation();                          // don't open the "replace image" picker
    const before = { image: sc.image, image_name: sc.image_name };
    sc.image = ""; sc.image_name = "";            // the file stays in media/, so Undo can restore it
    markDirty(); renderScenes(); updateBanner();
    toast(`Scene ${i + 1}: image removed.`, "Undo", () => { Object.assign(sc, before); markDirty(); renderScenes(); updateBanner(); }, 8000);
  });
  $(".act-replace", el).addEventListener("click", () => pickReplacement(sc.id));
  $(".act-dup", el).addEventListener("click", () => {
    state.project.scenes.splice(i + 1, 0, { ...clone(sc), id: uid() });
    markDirty(); renderScenes();
  });
  $(".act-del", el).addEventListener("click", async () => {
    if ((sc.script || "").trim() && !(await confirmBox("Delete scene?", `Scene ${i + 1} and its script will be removed.`, "Delete scene"))) return;
    const [removed] = state.project.scenes.splice(i, 1);
    markDirty(); renderScenes();
    toast(`Scene ${i + 1} deleted.`, "Undo", () => {
      state.project.scenes.splice(Math.min(i, state.project.scenes.length), 0, removed);
      markDirty(); renderScenes();
    }, 8000);
  });
  $(".act-up", el).addEventListener("click", () => moveScene(i, i - 1));
  $(".act-down", el).addEventListener("click", () => moveScene(i, i + 1));
  $(".act-play", el).addEventListener("click", (e) => playScene(i, e.currentTarget));
  $(".act-image", el).addEventListener("click", () => openImageModal(i));

  // drag to reorder (only from the handle) + drop an image file to replace
  const handle = $(".handle", el);
  handle.addEventListener("mousedown", () => { el.draggable = true; });
  el.addEventListener("dragstart", (e) => {
    if (!el.draggable) return;
    e.dataTransfer.setData("text/x-scene", String(i));
    e.dataTransfer.effectAllowed = "move";
    el.classList.add("dragging");
  });
  el.addEventListener("dragend", () => { el.draggable = false; el.classList.remove("dragging"); clearDropMarks(); });
  el.addEventListener("dragover", (e) => {
    const types = e.dataTransfer.types;
    if (types.includes("text/x-scene")) {
      e.preventDefault();
      clearDropMarks();
      const r = el.getBoundingClientRect();
      el.classList.add(e.clientY < r.top + r.height / 2 ? "drop-before" : "drop-after");
    } else if (types.includes("Files")) {
      e.preventDefault(); e.stopPropagation();
      el.classList.add("file-over");
    }
  });
  el.addEventListener("dragleave", () => el.classList.remove("file-over", "drop-before", "drop-after"));
  el.addEventListener("drop", async (e) => {
    const from = e.dataTransfer.getData("text/x-scene");
    e.preventDefault(); e.stopPropagation();
    if (from !== "") {
      const before = el.classList.contains("drop-before");
      clearDropMarks();
      moveScene(+from, before ? i : i + 1, true);
    } else if (e.dataTransfer.files.length) {
      el.classList.remove("file-over");
      await replaceImage(sc.id, e.dataTransfer.files[0]);
    }
  });
  updateSceneInfo(el, sc, i);
  return el;
}

function clearDropMarks() {
  list.querySelectorAll(".drop-before, .drop-after, .file-over").forEach((n) => n.classList.remove("drop-before", "drop-after", "file-over"));
}

function moveScene(from, to, insertMode = false) {
  const scenes = state.project.scenes;
  if (insertMode) { if (to > from) to -= 1; }
  if (to < 0 || to >= scenes.length || to === from) return;
  const [sc] = scenes.splice(from, 1);
  scenes.splice(to, 0, sc);
  markDirty(); renderScenes();
}

function updateSceneInfo(el, sc, i) {
  const text = (sc.script || "").trim();
  const words = text ? text.split(/\s+/).length : 0;
  const sentences = text ? (text.match(/[.!?…]+(\s|$)/g) || []).length || 1 : 0;
  const shots = extraShots(sc).filter((s) => s.image).length;
  $(".stats", el).textContent = (words ? `${sentences} sentence${sentences === 1 ? "" : "s"} · ${words} words` : "No script yet") +
    (shots ? ` · 🎬 ${shots + 1} shots` : "");
  const chip = $(".duration", el), d = sceneDuration(i);
  chip.classList.toggle("ready", d !== null);
  chip.classList.toggle("stale", d === null);
  chip.textContent = d !== null ? `⏱ ${fmtSec(d)}` : (text ? "⏱ not generated" : "⏱ —");
}

function updateTotals() {
  const scenes = state.project.scenes;
  $("#sceneCount").textContent = scenes.length ? `(${scenes.length})` : "";
  list.querySelectorAll(".scene").forEach((el, i) => updateSceneInfo(el, scenes[i], i));
  const ds = scenes.map((_, i) => sceneDuration(i));
  $("#totalDuration").textContent = !scenes.length ? ""
    : ds.every((d) => d !== null) ? `Total ${fmtSec(ds.reduce((a, b) => a + b, 0))}`
    : "Total: click 🎙 Generate narration";
}

async function addImagesAsScenes(files) {
  try {
    const uploaded = await uploadFiles(files);
    uploaded.forEach((u) => state.project.scenes.push({ id: uid(), image: u.path, image_name: u.name, script: "", motion: "default" }));
    markDirty(); renderScenes();
    toast(`Added ${uploaded.length} scene${uploaded.length === 1 ? "" : "s"}. Next: click Import full script to paste your narration.`);
  } catch (e) { showMessage("Could not add images", e.message); }
}

let replaceTarget = null;
function pickReplacement(id) { replaceTarget = id; $("#replaceInput").value = ""; $("#replaceInput").click(); }
$("#replaceInput").addEventListener("change", (e) => { if (e.target.files[0]) replaceImage(replaceTarget, e.target.files[0]); });

async function replaceImage(id, file) {
  try {
    const [u] = await uploadFiles([file]);
    const sc = state.project.scenes.find((s) => s.id === id);
    if (!sc) return;
    state.missing.delete(sc.image);
    sc.image = u.path; sc.image_name = u.name;
    markDirty(); renderScenes(); updateBanner();
  } catch (e) { showMessage("Could not replace image", e.message); }
}

/* per-scene narration preview */
const player = $("#player");
async function playScene(i, btn) {
  const sc = state.project.scenes[i];
  if (!(sc.script || "").trim()) { toast("Write the narration for this scene first."); return; }
  btn.classList.add("busy"); btn.disabled = true;
  try {
    const r = await api("/api/scene_audio", { project: state.project, index: i });
    state.narration[narrationSig(sc)] = { speech: r.speech, audio_url: r.audio_url, captions: r.captions };
    updateTotals(); scheduleAutosave();
    player.src = r.audio_url; player.play();
  } catch (e) { showMessage("Narration failed", e.message); }
  finally { btn.classList.remove("busy"); btn.disabled = false; }
}

/* ---------------------------------------------------------------- settings UI */
const sec = (v) => `${(+v).toFixed(2)} s`;
const BIND = [
  ["sVoice", "voice", "voice"], ["sSpeed", "voice", "speed", "num", "oSpeed", (v) => `${(+v).toFixed(2)}×`],
  ["sSubEnabled", "subtitles", "enabled", "bool"], ["sFont", "subtitles", "font"],
  ["sSize", "subtitles", "size", "num"], ["sPosX", "subtitles", "position_x", "num"],
  ["sMaxW", "subtitles", "max_width", "num"],
  ["sWords", "subtitles", "words_per_caption", "num", "oWords", (v) => `~${v}`],
  ["sOutline", "subtitles", "outline", "num", "oOutline", (v) => v],
  ["sShadow", "subtitles", "shadow", "num", "oShadow", (v) => v],
  ["sPos", "subtitles", "position", "num"],
  ["sColor", "subtitles", "color"], ["sOutlineColor", "subtitles", "outline_color"],
  ["sBold", "subtitles", "bold", "bool"], ["sUpper", "subtitles", "uppercase", "bool"],
  ["igNoText", "imagegen", "no_text", "bool"], ["igUsePrev", "imagegen", "continuity", "bool"], ["igEditPrev", "imagegen", "edit_prev", "bool"], ["epWorld", "story", "world"],
  ["epRuined", "story", "ruined", "bool"],
  ["tEnabled", "title", "enabled", "bool"], ["tFont", "title", "font"], ["tColor", "title", "color"],
  ["tHighlight", "title", "highlight"], ["tOutlineColor", "title", "outline_color"],
  ["tUpper", "title", "uppercase", "bool"], ["tBold", "title", "bold", "bool"],
  ["tOutline", "title", "outline", "num", "oTOutline", (v) => v], ["tShadow", "title", "shadow", "num", "oTShadow", (v) => v],
  ["tSpacing", "title", "line_spacing", "num"], ["tPosX", "title", "position_x", "num"], ["tPosY", "title", "position_y", "num"], ["tDuration", "title", "duration", "num"],
  ["wEnabled", "watermark", "enabled", "bool"], ["wText", "watermark", "text"], ["wFont", "watermark", "font"],
  ["wPosX", "watermark", "position_x", "num"], ["wPosY", "watermark", "position_y", "num"],
  ["wSize", "watermark", "size", "num"], ["wOpacity", "watermark", "opacity", "num"],
  ["wOutline", "watermark", "outline", "num", "oWOutline", (v) => v], ["wShadow", "watermark", "shadow", "num", "oWShadow", (v) => v],
  ["wColor", "watermark", "color"], ["wOutlineColor", "watermark", "outline_color"], ["wBold", "watermark", "bold", "bool"],
  ["mEnabled", "music", "enabled", "bool"], ["mVolume", "music", "volume", "num"], ["mFade", "music", "fade_out", "num"],
  ["mDuck", "music", "duck", "bool"],
  ["sMotion", "motion", "default"], ["sIntensity", "motion", "intensity"], ["sCuts", "motion", "cuts", "bool"], ["sFit", "motion", "fit"],
  ["sTransition", "transition", "type"], ["sTransDur", "transition", "duration", "num", "oTransDur", sec],
  ["sPause", "timing", "scene_pause", "num", "oPause", sec], ["sSentPause", "timing", "sentence_pause", "num", "oSentPause", sec],
  ["sLead", "timing", "lead_in", "num", "oLead", sec], ["sEnd", "timing", "end_hold", "num", "oEnd", sec],
  ["sSilent", "timing", "silent_scene", "num", "oSilent", sec],
  ["sOutDir", "export", "output_dir"], ["sFilename", "export", "filename"],
  ["sFps", "export", "fps", "num"], ["sQuality", "export", "quality"],
];

function settingsToUI() {
  fillVoiceOptions(engineOf(S().voice.voice));      // the voice list must match the voice's engine before its value is set
  for (const [id, section, key, type, out, fmt] of BIND) {
    const el = $("#" + id), v = S()[section][key];
    if (type === "bool") el.checked = !!v; else el.value = v ?? "";
    if (out) $("#" + out).textContent = fmt ? fmt(v) : v;
    syncNumber(id, v);
  }
  $("#sTransDur").disabled = S().transition.type === "cut";
  renderTitleLines();
  updateFormatUI();
  updateMusicUI();
  updateVoiceUI();
  $("#projectName").value = state.project.name || "";
}

function bindSettings() {
  for (const [id, section, key, type, out, fmt] of BIND) {
    const el = $("#" + id);
    const handler = () => {
      let v = type === "bool" ? el.checked : el.value;
      if (type === "num") v = +v;
      S()[section][key] = v;
      if (out) $("#" + out).textContent = fmt ? fmt(v) : v;
      syncNumber(id, v);
      if (POSITION_IDS.includes(id) && state.preview.url) setPositioning(true);
      if (id === "sTransition") $("#sTransDur").disabled = v === "cut";
      if (id === "sMotion") renderScenes(); else updateTotals();
      updatePoster();
      markDirty();
    };
    el.addEventListener(el.tagName === "SELECT" || type === "bool" ? "change" : "input", handler);
  }
  $("#projectName").addEventListener("input", (e) => { state.project.name = e.target.value; markDirty(); });
}

/* ---- voice engines: Kokoro (local) and the online services, each with its own voice list ---- */
const ENGINES = {
  kokoro: { name: "Kokoro", note: "Uses your local Kokoro install." },
  cartesia: { name: "Cartesia", status: "cartesia", api: "cartesia", keyBox: "#cartesiaKey", state: "#cartesiaState",
    keyHint: "sk_car_… — paste to add Cartesia voices" },
  eleven: { name: "ElevenLabs", status: "elevenlabs", api: "elevenlabs", keyBox: "#elevenKey", state: "#elevenState",
    keyHint: "sk_… — paste to add ElevenLabs voices" },
};
const engineOf = (voice) => (String(voice || "").startsWith("cartesia:") ? "cartesia" : String(voice || "").startsWith("eleven:") ? "eleven" : "kokoro");
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

function fillVoiceOptions(engine) {
  $("#sEngine").value = engine;
  const list = STATUS.voices.filter((v) => engineOf(v.id) === engine);
  const byGroup = {};
  list.forEach((v) => (byGroup[v.language] ||= []).push(v));
  $("#sVoice").innerHTML = list.length ? Object.entries(byGroup).map(([group, vs]) =>
    `<optgroup label="${esc(group.replace(/^(Cartesia|ElevenLabs) · /, ""))}">${vs.map((v) => `<option value="${v.id}">${engine === "kokoro"
      ? `${v.label.split(" — ")[0]} (${v.id})` : `${esc(v.name)}${v.mine ? " ★" : ""}${v.detail ? ` — ${esc(v.detail)}` : ""}`}</option>`).join("")}</optgroup>`).join("")
    : `<option value="" disabled selected>${engine === "kokoro" ? "Kokoro is not set up" : `Add your ${ENGINES[engine].name} API key below`}</option>`;
  $("#voiceCount").textContent = list.length ? `${list.length} voices` : "";
}

function fillStaticOptions() {
  let voice = "";
  try { voice = S().voice.voice; } catch { /* no project loaded yet */ }
  fillVoiceOptions(engineOf(voice));
  updateVoiceUI();
  $("#sMotion").innerHTML = STATUS.motions.map((m) => `<option value="${m}">${MOTION_LABELS[m] || m}</option>`).join("");
  $("#fontList").innerHTML = STATUS.fonts.map((f) => `<option value="${f.replace(/"/g, "&quot;")}">`).join("");
}

function updateVoiceUI() {
  const engine = $("#sEngine").value;
  for (const box of document.querySelectorAll(".cloud-key")) box.hidden = box.dataset.engine !== engine;
  for (const e of ["cartesia", "eleven"]) {
    const c = STATUS[ENGINES[e].status] || {};
    $(ENGINES[e].state).textContent = !c.configured ? "not set" : c.error ? "⚠ not working" : `connected · ${c.count} voices`;
    $(ENGINES[e].state).title = c.error || "";
    $(ENGINES[e].keyBox).placeholder = c.configured ? "Saved — paste a new key to replace it, or clear and Save to remove" : ENGINES[e].keyHint;
  }
  $("#voiceNote").textContent = engine === "kokoro" ? ENGINES.kokoro.note
    : `${ENGINES[engine].name} voice: generated online, cached after the first time.`;
}

// Switching engine shows that engine's voices and picks its first one (your own voices are listed first).
$("#sEngine").addEventListener("change", () => {
  const engine = $("#sEngine").value;
  fillVoiceOptions(engine);
  const first = $("#sVoice").querySelector("option:not([disabled])");
  if (first) { $("#sVoice").value = first.value; $("#sVoice").dispatchEvent(new Event("change")); }
  updateVoiceUI();
});
$("#sVoice").addEventListener("change", updateVoiceUI);

// Voices designed or added on ElevenLabs / Cartesia after the app started only show up after a re-fetch.
$("#btnVoiceRefresh").addEventListener("click", async (e) => {
  const btn = e.currentTarget, engine = $("#sEngine").value, keep = $("#sVoice").value;
  btn.disabled = true;
  try {
    STATUS = await api("/api/status?refresh_voices=1");
    fillVoiceOptions(engine);
    if ([...$("#sVoice").options].some((o) => o.value === keep)) $("#sVoice").value = keep;
    updateVoiceUI();
    const n = STATUS.voices.filter((v) => engineOf(v.id) === engine).length;
    toast(`Voice list updated — ${n} ${engine === "kokoro" ? "Kokoro" : ENGINES[engine].name} voices.`);
  } catch (err) { showMessage("Couldn't refresh voices", err.message); }
  finally { btn.disabled = false; }
});

for (const engine of ["cartesia", "eleven"]) {
  const { name, api: path, keyBox, status } = ENGINES[engine];
  const btn = $(engine === "cartesia" ? "#btnCartesiaSave" : "#btnElevenSave");
  btn.addEventListener("click", async () => {
    const input = $(keyBox);
    if (!input.value.trim() && !(STATUS[status] || {}).configured) { input.focus(); return; }
    btn.disabled = true;
    try {
      const r = await api(`/api/${path}/key`, { key: input.value.trim() });
      input.value = "";
      STATUS = await api("/api/status");
      settingsToUI();
      if ($("#sEngine").value !== engine) { $("#sEngine").value = engine; $("#sEngine").dispatchEvent(new Event("change")); }
      toast(r.count ? `${name} connected — ${r.count} voices.` : `${name} key removed.`);
    } catch (e) { showMessage(`${name} key not saved`, e.message); }
    finally { btn.disabled = false; }
  });
}

// Quick subtitle switch under the preview; drives the same setting as "Burn subtitles into video".
$("#btnSubToggle").addEventListener("click", () => {
  const box = $("#sSubEnabled");
  box.checked = !box.checked;
  box.dispatchEvent(new Event("change"));
  toast(box.checked ? "Subtitles on — they'll be burned into the video." : "Subtitles off — the video will have no captions.");
});

$("#btnTestVoice").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.classList.add("busy"); btn.disabled = true;
  try {
    const first = state.project.scenes.find((s) => (s.script || "").trim());
    const r = await api("/api/test_voice", { voice: S().voice.voice, speed: S().voice.speed, text: first ? first.script : "" });
    player.src = r.audio_url; player.play();
  } catch (err) { showMessage("Voice test failed", err.message); }
  finally { btn.classList.remove("busy"); btn.disabled = false; }
});

$("#btnBrowse").addEventListener("click", async () => {
  const r = await api("/api/dialog/folder", { initial: S().export.output_dir });
  if (r.path) { S().export.output_dir = r.path; $("#sOutDir").value = r.path; markDirty(); }
});

/* ---------------------------------------------------------------- video format (9:16 / 16:9) */
// Subtitle size/position/width that suit each format; swapped only if the user hasn't customised them.
const SUB_LAYOUT = { landscape: { size: 64, position: 8, max_width: 70, outline: 4.5, shadow: 1.5 } };
function subLayout(format) {
  if (format === "landscape") return SUB_LAYOUT.landscape;
  const d = STATUS.defaults.subtitles;
  return { size: d.size, position: d.position, max_width: d.max_width, outline: d.outline, shadow: d.shadow };
}
function currentFormat() {
  const [w, h] = String(S().export.resolution).split("x").map(Number);
  return { format: w > h ? "landscape" : "vertical", p: Math.min(w, h) || 1080 };
}
function setFormat(format, p) {
  const cur = currentFormat();
  p = p || cur.p;
  if (format === cur.format && p === cur.p) return;
  const long = p === 720 ? 1280 : 1920;
  S().export.resolution = format === "landscape" ? `${long}x${p}` : `${p}x${long}`;
  if (format !== cur.format) {
    const s = S().subtitles, old = subLayout(cur.format);
    if (Object.keys(old).every((k) => +s[k] === +old[k])) {
      setSubtitleValues(subLayout(format));
    } else {
      toast("Format changed. You customised the subtitles, so check their size and position in the preview.");
    }
    resnapWatermark(cur.format, format);
  }
  updateFormatUI();
  updatePoster();
  markDirty();
}
function updateFormatUI() {
  const { format, p } = currentFormat();
  document.body.classList.toggle("landscape", format === "landscape");
  document.querySelectorAll(".format-switch button").forEach((b) => {
    b.classList.toggle("active", b.dataset.format === format);
    b.setAttribute("aria-checked", String(b.dataset.format === format));
  });
  $("#sFormat").value = format;
  $("#sResP").value = String(p);
  const [w, h] = S().export.resolution.split("x");
  $("#exportHint").textContent = `${w} × ${h} MP4 · H.264 · AAC · yuv420p — ready for ${format === "landscape" ? "regular YouTube videos" : "YouTube Shorts and Facebook Reels"}.`;
}
document.querySelectorAll(".format-switch button").forEach((b) => b.addEventListener("click", () => setFormat(b.dataset.format)));
$("#sFormat").addEventListener("change", (e) => setFormat(e.target.value));
$("#sResP").addEventListener("change", (e) => setFormat(currentFormat().format, +e.target.value));

/* ---------------------------------------------------------------- title text (top overlay) */
const TITLE_HIGHLIGHT = /\*([^*]+)\*/g;

function setTitle(values) {
  Object.assign(S().title, values);
  for (const [id, section, key, , out, fmt] of BIND) {
    if (section !== "title" || !(key in values)) continue;
    const el = $("#" + id);
    if (el.type === "checkbox") el.checked = !!values[key]; else el.value = values[key];
    syncNumber(id, values[key]);
    if (out) $("#" + out).textContent = fmt ? fmt(values[key]) : values[key];
  }
  updatePoster();
  markDirty();
}

function titleChanged() {
  const t = S().title;
  if (!t.enabled && t.lines.some((l) => (l.text || "").trim())) setTitle({ enabled: true });   // typing turns it on
  if (state.preview.url) setPositioning(true);
  updatePoster();
  markDirty();
}

function renderTitleLines() {
  const box = $("#titleLines"), t = S().title;
  if (!Array.isArray(t.lines) || !t.lines.length) t.lines = [{ text: "", size: 90, offset: 0 }];
  box.innerHTML = `<div class="title-lines-head"><span>Text</span><span>Size</span><span title="Move this line up (−) or down (+), in px">Move ↕</span><span></span></div>`;
  t.lines.forEach((line, i) => {
    const row = document.createElement("div");
    row.className = "title-line";
    row.innerHTML = `<input spellcheck="true" placeholder="${i === 0 ? "*ZOMBIE* OUTBREAK:" : "Next line"}">
      <input type="number" class="num" min="16" max="240" step="1" title="Size of this line (px)">
      <span class="off"><input type="number" class="num" min="-400" max="400" step="2" title="Move only this line up (negative) or down (positive), in px"><span>px</span></span>
      <button class="icon-btn" title="Remove this line">✕</button>`;
    const [text, size, offWrap, del] = row.children;
    const off = offWrap.querySelector("input");
    text.value = line.text || "";
    size.value = line.size || 90;
    off.value = line.offset || 0;
    off.addEventListener("input", () => { if (off.value !== "" && !isNaN(+off.value)) { line.offset = Math.max(-400, Math.min(400, +off.value)); titleChanged(); } });
    text.addEventListener("input", () => { line.text = text.value; titleChanged(); });
    size.addEventListener("input", () => { if (+size.value >= 16) { line.size = Math.min(240, +size.value); titleChanged(); } });
    del.addEventListener("click", () => {
      t.lines.splice(i, 1);
      renderTitleLines(); titleChanged();
    });
    box.appendChild(row);
  });
}
$("#btnAddTitleLine").addEventListener("click", () => {
  const lines = S().title.lines, last = lines[lines.length - 1];
  lines.push({ text: "", size: Math.max(30, Math.round((last?.size || 90) * 0.65)), offset: 0 });   // e.g. a smaller "PART 2"
  renderTitleLines();
  $("#titleLines").lastElementChild.querySelector("input").focus();
  markDirty();
});
$("#btnTitleCenter").addEventListener("click", () => setTitle({ position_x: 50 }));
$("#btnTitleReset").addEventListener("click", () => setTitle({ position_x: 50, position_y: 5 }));

function updateTitlePreview(scale) {
  const t = S().title, el = $("#posterTitle");
  const lines = (t.lines || []).filter((l) => (l.text || "").trim());
  el.hidden = !t.enabled || !lines.length;
  $("#titleWarn").hidden = true;
  if (el.hidden) return;
  el.innerHTML = "";
  const k = assSizeFactor(t.font, t.bold);
  for (const line of lines) {
    const row = document.createElement("div");
    const text = t.uppercase ? line.text.trim().toUpperCase() : line.text.trim();
    let pos = 0;
    for (const m of text.matchAll(TITLE_HIGHLIGHT)) {
      row.appendChild(document.createTextNode(text.slice(pos, m.index)));
      const span = document.createElement("span");
      span.style.color = t.highlight;
      span.textContent = m[1];
      row.appendChild(span);
      pos = m.index + m[0].length;
    }
    row.appendChild(document.createTextNode(text.slice(pos).replace(/\*/g, "")));
    // Same layout as the renderer: a slot of size*spacing per line, text centered in it, then this line's own offset.
    const spacing = Math.min(200, Math.max(40, +t.line_spacing || 85)) / 100;
    row.style.fontSize = `calc(${line.size * scale * k}cqh)`;
    row.style.lineHeight = `calc(${line.size * spacing * scale}cqh)`;
    row.style.position = "relative";
    row.style.top = `calc(${(+line.offset || 0) * scale}cqh)`;
    el.appendChild(row);
  }
  el.style.left = `${t.position_x}%`;
  el.style.top = `${t.position_y}%`;
  el.style.fontFamily = `"${t.font}", Impact, sans-serif`;
  el.style.fontWeight = t.bold ? "700" : "400";
  el.style.color = t.color;
  el.style.webkitTextStroke = t.outline ? `calc(${t.outline * 2 * scale}cqh) ${t.outline_color}` : "0";
  el.style.textShadow = t.shadow ? `0 calc(${t.shadow * scale}cqh) calc(${t.shadow * scale}cqh) rgba(0,0,0,.6)` : "none";
  // Lines are never wrapped (so the layout is exactly what you typed): warn when one is too wide.
  const box = $("#previewBox").getBoundingClientRect(), r = el.getBoundingClientRect();
  if (box.width && (r.left < box.left - 1 || r.right > box.right + 1)) {
    const w = $("#titleWarn");
    w.hidden = false;
    w.textContent = "⚠ The title is wider than the video. Make a line smaller or split it into two lines.";
  }
}

/* ---------------------------------------------------------------- watermark */
const ANCHORS = { tl: [0, 0, "Top left"], tc: [.5, 0, "Top center"], tr: [1, 0, "Top right"],
  ml: [0, .5, "Middle left"], c: [.5, .5, "Center"], mr: [1, .5, "Middle right"],
  bl: [0, 1, "Bottom left"], bc: [.5, 1, "Bottom center"], br: [1, 1, "Bottom right"] };
const WM_MARGIN = 48;   // px in the 1080p frame between a corner watermark and the edge

function setWatermark(values) {
  Object.assign(S().watermark, values);
  for (const [id, section, key, , out, fmt] of BIND) {
    if (section !== "watermark" || !(key in values)) continue;
    const el = $("#" + id);
    if (el.type === "checkbox") el.checked = !!values[key]; else el.value = values[key];
    syncNumber(id, values[key]);
    if (out) $("#" + out).textContent = fmt ? fmt(values[key]) : values[key];
  }
  updatePoster();
  markDirty();
}

/* Snap to one of nine spots: the anchor point of the text sits WM_MARGIN px from the edges. */
function snappedPos(anchor, format) {
  const [fx, fy] = ANCHORS[anchor] || ANCHORS.br;
  const land = format === "landscape";
  const mx = (WM_MARGIN / (land ? 1920 : 1080)) * 100, my = (WM_MARGIN / (land ? 1080 : 1920)) * 100;
  const pos = (f, m) => +(f === 0 ? m : f === 1 ? 100 - m : 50).toFixed(1);
  return { position_x: pos(fx, mx), position_y: pos(fy, my) };
}
function snapWatermark(anchor) {
  setWatermark({ anchor, ...snappedPos(anchor, currentFormat().format), enabled: true });
}
/* On a format change, a watermark sitting on a snap spot moves to the same spot in the new format
   (same pixel margin from the edges); a hand-placed one keeps its X/Y percentages. */
function resnapWatermark(oldFormat, newFormat) {
  const w = S().watermark, was = snappedPos(w.anchor, oldFormat);
  const untouched = +w.position_x === 96 && +w.position_y === 96;
  if (!untouched && (+w.position_x !== was.position_x || +w.position_y !== was.position_y)) return;
  const pos = snappedPos(w.anchor, newFormat);
  Object.assign(w, pos);
  [["wPosX", pos.position_x], ["wPosY", pos.position_y]].forEach(([id, v]) => { $("#" + id).value = v; syncNumber(id, v); });
}
document.querySelectorAll("#wAnchorGrid button").forEach((b) => b.addEventListener("click", () => snapWatermark(b.dataset.anchor)));
$("#wText").addEventListener("input", () => {
  // Typing a watermark switches it on, so it shows up right away.
  const w = S().watermark;
  if (!$("#wText").value.trim() || w.enabled) return;
  if (+w.position_x === 96 && +w.position_y === 96) snapWatermark(w.anchor || "br");   // first use: bottom right
  else setWatermark({ enabled: true });
});

function updateWatermarkPreview(scale) {
  const w = S().watermark, el = $("#posterWatermark");
  const text = (w.text || "").trim();
  el.hidden = !w.enabled || !text;
  const anchor = ANCHORS[w.anchor] ? w.anchor : "br";
  document.querySelectorAll("#wAnchorGrid button").forEach((b) => b.classList.toggle("active", b.dataset.anchor === anchor));
  $("#wAnchorName").textContent = ANCHORS[anchor][2];
  if (el.hidden) return;
  const [fx, fy] = ANCHORS[anchor];
  el.textContent = text;
  el.style.left = `${w.position_x}%`;
  el.style.top = `${w.position_y}%`;
  el.style.transform = `translate(${-fx * 100}%, ${-fy * 100}%)`;
  el.style.fontFamily = `"${w.font}", Arial, sans-serif`;
  el.style.fontWeight = w.bold ? "700" : "400";
  el.style.fontSize = `calc(${w.size * scale * assSizeFactor(w.font, w.bold)}cqh)`;
  el.style.color = w.color;
  el.style.opacity = w.opacity / 100;
  el.style.webkitTextStroke = w.outline ? `calc(${w.outline * 2 * scale}cqh) ${w.outline_color}` : "0";
  el.style.textShadow = w.shadow ? `0 calc(${w.shadow * scale}cqh) calc(${w.shadow * scale}cqh) rgba(0,0,0,.5)` : "none";
}

/* ---------------------------------------------------------------- preview pane */
/* Which scene the middle preview shows. Click a scene card or use ◀ ▶; with a rendered,
   up-to-date preview video, selecting a scene jumps the video to where that scene starts. */
function updateStepper() {
  const n = state.project.scenes.length, i = state.selected || 0;
  $("#sceneStepLabel").textContent = n ? `Scene ${i + 1} / ${n}` : "No scenes";
  $("#btnPrevScene").disabled = i <= 0;
  $("#btnNextScene").disabled = i >= n - 1;
  document.querySelectorAll(".scene").forEach((el, k) => el.classList.toggle("selected", k === i));
}

function selectScene(i, { scroll = false } = {}) {
  const n = state.project.scenes.length;
  if (!n) return;
  state.selected = Math.min(Math.max(0, i), n - 1);
  const starts = state.preview.starts;
  const fresh = state.preview.url && state.preview.sig === renderSig(state.project);
  if (fresh && starts && starts[state.selected] !== undefined && !positioning) {
    const v = $("#previewVideo");
    v.pause();
    v.currentTime = starts[state.selected] + 0.05;
  } else if (state.preview.url && !positioning) {
    setPositioning(true);            // stale or unknown timing: show the scene as a still frame
  }
  updatePoster();
  if (scroll) list.children[state.selected]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}
$("#btnPrevScene").addEventListener("click", () => selectScene((state.selected || 0) - 1, { scroll: true }));
$("#btnNextScene").addEventListener("click", () => selectScene((state.selected || 0) + 1, { scroll: true }));

/* The still preview plays the selected scene's captions one after another, like the video.
   With generated narration it uses the real captions and timing; otherwise an estimate. */
const capPlay = { key: "", phrases: [], idx: 0, timer: null };

function scenePhrases(sc) {
  const n = sc && state.narration[narrationSig(sc)];
  if (n && n.captions && n.captions.length) {
    return n.captions.map((c, k) => ({ text: c.text, secs: Math.max(0.8, (n.captions[k + 1]?.start ?? c.end + 0.4) - c.start) }));
  }
  const target = Math.max(2, +S().subtitles.words_per_caption || 5), out = [];
  for (const sentence of ScriptSplit.splitSentences((sc?.script || "").replace(/\s+/g, " ").trim())) {
    const w = sentence.split(" ").filter(Boolean);
    const parts = w.length <= target + 1 ? 1 : Math.ceil(w.length / target);
    for (let p = 0; p < parts; p++) {
      const chunk = w.slice(Math.round((p * w.length) / parts), Math.round(((p + 1) * w.length) / parts));
      if (chunk.length) out.push({ text: chunk.join(" "), secs: 0.45 + chunk.length * 0.32 });
    }
  }
  return out;
}

function playCaptions(sc) {
  const s = S().subtitles;
  const phrases = scenePhrases(sc);
  const key = JSON.stringify([sc?.id, phrases.map((p) => [p.text, +p.secs.toFixed(2)]), s.uppercase]);   // timing too: real timing replaces the estimate
  if (key !== capPlay.key) {                       // new scene or new text: start from the first caption
    capPlay.key = key; capPlay.phrases = phrases; capPlay.idx = 0;
    clearTimeout(capPlay.timer); capPlay.timer = null;
  }
  showCaption();
}

function showCaption() {
  const cap = $("#posterCaption"), list = capPlay.phrases, s = S().subtitles;
  const text = list.length ? list[capPlay.idx % list.length].text : "the world was about to end.";
  cap.textContent = s.uppercase ? text.toUpperCase() : text;
  $("#capStepLabel").textContent = list.length > 1 ? `Caption ${(capPlay.idx % list.length) + 1} / ${list.length}` : "";
  if (list.length > 1 && !capPlay.timer) {
    capPlay.timer = setTimeout(() => {
      capPlay.timer = null;
      if (!cap.classList.contains("dragging")) capPlay.idx = (capPlay.idx + 1) % list.length;   // hold while dragging
      showCaption();
    }, list[capPlay.idx % list.length].secs * 1000);
  }
}

function updatePoster() {
  const scenes = state.project.scenes;
  state.selected = Math.min(Math.max(0, state.selected || 0), Math.max(0, scenes.length - 1));
  const s = S().subtitles, current = scenes[state.selected];
  const shown = current && current.image && !state.missing.has(current.image) ? current : null;
  const img = $("#posterImg");
  $("#poster").classList.toggle("cover", S().motion.fit === "cover");
  if (shown) img.src = imgUrl(shown.image); else img.removeAttribute("src");
  updateStepper();
  const cap = $("#posterCaption");
  playCaptions(current);
  cap.hidden = !s.enabled;
  const cc = $("#btnSubToggle");
  cc.classList.toggle("on", !!s.enabled);
  cc.setAttribute("aria-checked", String(!!s.enabled));
  $("#subToggleLabel").textContent = s.enabled ? "Subtitles on" : "Subtitles off";
  // ASS sizes are in a 1080p frame (1080x1920 vertical, 1920x1080 landscape); cqh = 1% of preview height
  const scale = 100 / (currentFormat().format === "landscape" ? 1080 : 1920);
  cap.style.fontFamily = `"${s.font}", "Arial Black", sans-serif`;
  cap.style.fontWeight = s.bold ? "700" : "400";  // ASS Bold = weight 700
  cap.style.fontSize = `calc(${s.size * scale * assSizeFactor(s.font, s.bold)}cqh)`;
  cap.style.color = s.color;
  cap.style.webkitTextStroke = `calc(${s.outline * 2 * scale}cqh) ${s.outline_color}`;
  cap.style.textShadow = s.shadow ? `0 calc(${s.shadow * scale}cqh) calc(${s.shadow * scale}cqh) rgba(0,0,0,.6)` : "none";
  const num = (v, d) => (Number.isFinite(+v) && v !== "" && v !== null ? +v : d);
  // Same rule as captions.caption_margins(): near an edge the box narrows so the text stays centered at X.
  const x = Math.min(100, Math.max(0, num(s.position_x, 50)));
  const half = Math.max(12, Math.min(num(s.max_width, 84) / 2, x, 100 - x));
  const center = Math.min(Math.max(x, half), 100 - half);
  cap.style.left = `${center - half}%`;
  cap.style.width = `${2 * half}%`;
  cap.style.right = "auto";
  cap.style.bottom = `${s.position}%`;
  updateWatermarkPreview(scale);
  updateTitlePreview(scale);
}

/* ASS "Fontsize" is the font's full line height (ascent + descent), CSS font-size is the em box.
   Measure the font so the preview caption is drawn at the same size libass renders it. */
const sizeFactors = {};
function assSizeFactor(font, bold) {
  const key = `${font}|${bold}`;
  if (!(key in sizeFactors)) {
    let k = 1;
    try {
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.font = `${bold ? 700 : 400} 100px "${font}", "Arial Black", sans-serif`;
      const m = ctx.measureText("Hg");
      const h = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent;
      if (h > 50 && h < 250) k = 100 / h;
    } catch { /* keep 1 */ }
    sizeFactors[key] = k;
  }
  return sizeFactors[key];
}

function updatePreviewStale() {
  const has = !!state.preview.url;
  $("#previewStale").hidden = !has || state.preview.sig === renderSig(state.project);
}

function showPreview(url) {
  const v = $("#previewVideo");
  v.src = url;
  setPositioning(false);
}

/* Subtitle position: number boxes, drag on the preview, positioning mode. */
const POSITION_IDS = ["sSize", "sPosX", "sPos", "sMaxW", "wPosX", "wPosY", "wSize", "wText", "tPosX", "tPosY"];
let positioning = false;

function syncNumber(id, v) {
  const box = document.querySelector(`.num[data-for="${id}"]`);
  if (box && document.activeElement !== box) box.value = v;
}
document.querySelectorAll(".num[data-for]").forEach((box) => {
  box.addEventListener("input", () => {
    if (box.value === "" || isNaN(+box.value)) return;
    const range = $("#" + box.dataset.for);
    const v = Math.min(+box.max, Math.max(+box.min, +box.value));
    range.value = v;
    range.dispatchEvent(new Event("input"));
  });
  box.addEventListener("change", () => { box.value = $("#" + box.dataset.for).value; });
});

function setSubtitleValues(values) {
  Object.assign(S().subtitles, values);
  for (const [id, section, key, , out, fmt] of BIND) {
    if (section !== "subtitles" || !(key in values)) continue;
    $("#" + id).value = values[key];
    syncNumber(id, values[key]);
    if (out) $("#" + out).textContent = fmt ? fmt(values[key]) : values[key];
  }
  updatePoster();
  markDirty();
}
$("#btnSubCenter").addEventListener("click", () => setSubtitleValues({ position_x: 50 }));
$("#btnSubReset").addEventListener("click", () => {
  const d = STATUS.defaults.subtitles;
  setSubtitleValues({ size: d.size, position_x: d.position_x, position: d.position, max_width: d.max_width });
});

function setPositioning(on) {
  positioning = on && !!state.preview.url;
  const hasVideo = !!state.preview.url && !positioning;
  const v = $("#previewVideo");
  if (!hasVideo) v.pause();
  v.hidden = !hasVideo;
  $("#poster").hidden = hasVideo;
  $("#poster").classList.toggle("positioning", positioning);
  const btn = $("#btnPosition");
  btn.classList.toggle("active", positioning);
  btn.textContent = positioning ? "▶ Back to video" : "✥ Adjust positions";
  btn.hidden = !state.preview.url;
  $("#posterHint").hidden = hasVideo;
  $("#posterHint").innerHTML = positioning
    ? "Drag the title, caption or watermark, then render the preview again"
    : "<b>Preview video</b> renders the real thing · drag the title, caption or watermark to move them";
}
$("#btnPosition").addEventListener("click", () => setPositioning(!positioning));

(() => {
  const cap = $("#posterCaption");
  let grab = null;
  cap.addEventListener("pointerdown", (e) => {
    const r = cap.getBoundingClientRect();
    grab = { dx: r.left + r.width / 2 - e.clientX, dy: r.bottom - e.clientY };
    cap.setPointerCapture(e.pointerId);
    cap.classList.add("dragging");
    e.preventDefault();
  });
  cap.addEventListener("pointermove", (e) => {
    if (!grab) return;
    const box = $("#previewBox").getBoundingClientRect();
    const x = ((e.clientX + grab.dx - box.left) / box.width) * 100;
    const y = ((box.bottom - (e.clientY + grab.dy)) / box.height) * 100;
    const round = (v, lo, hi) => Math.round(Math.min(hi, Math.max(lo, v)) * 2) / 2;
    setSubtitleValues({ position_x: round(x, 0, 100), position: round(y, 0, 92) });
  });
  const end = () => { grab = null; cap.classList.remove("dragging"); };
  cap.addEventListener("pointerup", end);
  cap.addEventListener("pointercancel", end);
})();
(() => {
  // Drag the watermark: keep its anchor (e.g. bottom-right corner of the text) under the pointer.
  const el = $("#posterWatermark");
  let grab = null;
  el.addEventListener("pointerdown", (e) => {
    const r = el.getBoundingClientRect(), [fx, fy] = ANCHORS[S().watermark.anchor] || ANCHORS.br;
    grab = { dx: r.left + r.width * fx - e.clientX, dy: r.top + r.height * fy - e.clientY };
    el.setPointerCapture(e.pointerId);
    el.classList.add("dragging");
    e.preventDefault();
  });
  el.addEventListener("pointermove", (e) => {
    if (!grab) return;
    const box = $("#previewBox").getBoundingClientRect();
    const clamp = (v) => Math.round(Math.min(100, Math.max(0, v)) * 2) / 2;
    setWatermark({ position_x: clamp(((e.clientX + grab.dx - box.left) / box.width) * 100),
      position_y: clamp(((e.clientY + grab.dy - box.top) / box.height) * 100) });
  });
  const end = () => { grab = null; el.classList.remove("dragging"); };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
})();
(() => {
  // Drag the title by its top-center point.
  const el = $("#posterTitle");
  let grab = null;
  el.addEventListener("pointerdown", (e) => {
    const r = el.getBoundingClientRect();
    grab = { dx: r.left + r.width / 2 - e.clientX, dy: r.top - e.clientY };
    el.setPointerCapture(e.pointerId);
    el.classList.add("dragging");
    e.preventDefault();
  });
  el.addEventListener("pointermove", (e) => {
    if (!grab) return;
    const box = $("#previewBox").getBoundingClientRect();
    const clamp = (v, hi) => Math.round(Math.min(hi, Math.max(0, v)) * 2) / 2;
    setTitle({ position_x: clamp(((e.clientX + grab.dx - box.left) / box.width) * 100, 100),
      position_y: clamp(((e.clientY + grab.dy - box.top) / box.height) * 100, 95) });
  });
  const end = () => { grab = null; el.classList.remove("dragging"); };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
})();

/* ---------------------------------------------------------------- jobs */
const JOB_LABEL = { narrate: "Generating narration", preview: "Rendering preview", export: "Exporting MP4" };

async function startJob(kind) {
  if (state.job) return;
  try {
    state.jobSnapshot = clone(state.project);
    const job = await api("/api/jobs", { kind, project: state.jobSnapshot });
    state.job = job;
    setBusy(true);
    setProgress(`${JOB_LABEL[kind]}…`, 0);
    pollJob();
  } catch (e) {
    if (!/another task is still running/i.test(e.message)) { showMessage("Could not start", e.message); return; }
    if (await confirmBox("Another task is still running", "A narration, preview or export started earlier is still running. Cancel it?", "Cancel that task")) {
      await api("/api/jobs/current/cancel", {}).catch(() => {});
      toast("Cancelled the running task. Try again in a moment.");
    }
  }
}

async function pollJob() {
  let j;
  try { j = await api(`/api/jobs/${state.job.id}`); }
  catch (e) { setTimeout(pollJob, 1000); return; }
  if (j.state === "running") {
    setProgress(j.stage, j.progress);
    setTimeout(pollJob, 400);
    return;
  }
  finishJob(j);
}

function absorbNarration(result) {
  const snap = state.jobSnapshot;
  (result.scenes || []).forEach((r, i) => {
    const sc = snap.scenes[i];
    if (sc) state.narration[narrationSig(sc, snap.settings)] = { speech: r.speech, audio_url: r.audio_url, captions: r.captions };
  });
  updateTotals(); scheduleAutosave();
}

function finishJob(j) {
  const kind = state.job.kind;
  state.job = null;
  setBusy(false);
  refreshCacheInfo();
  const fill = $("#progressFill");
  if (j.state === "done") {
    absorbNarration(j.result);
    fill.className = "progress-fill done";
    if (kind === "narrate") {
      setProgress(`Narration ready — ${j.result.scenes.length} scenes, ${fmtSec(j.result.duration)} total (${j.elapsed}s)`, 1);
    } else if (kind === "preview") {
      state.preview = { url: j.result.url, sig: renderSig(state.jobSnapshot), starts: (j.result.scenes || []).map((x) => x.start) };
      showPreview(`${j.result.url}?t=${Date.now()}`);
      updatePreviewStale();
      setProgress(`Preview ready — ${fmtSec(j.result.duration)} (rendered in ${j.elapsed}s)`, 1);
      $("#previewVideo").play().catch(() => {});
    } else {
      setProgress(`Exported ${j.result.path}`, 1);
      const btn = document.createElement("button");
      btn.className = "btn"; btn.textContent = "Show in folder";
      btn.onclick = () => api("/api/reveal", { path: j.result.path });
      showMessage("Export complete", `Saved ${j.result.width}×${j.result.height}, ${fmtSec(j.result.duration)}:\n${j.result.path}`, btn);
    }
  } else if (j.state === "cancelled") {
    fill.className = "progress-fill";
    setProgress("Cancelled. Temporary files were cleaned up.", 0);
  } else {
    fill.className = "progress-fill error";
    setProgress("Failed — see the message for details.", 1);
    showMessage(`${JOB_LABEL[kind]} failed`, j.error || "Unknown error");
  }
}

async function refreshCacheInfo() {
  try {
    const c = await api("/api/cache");
    $("#cacheInfo").textContent = `Cache: ${c.clips_mb + c.previews_mb} MB video · ${c.narration_mb} MB narration`;
  } catch { /* server busy or stopped */ }
}
$("#btnClearCache").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await api("/api/cache/clear", {});
    state.preview = { url: null, sig: null };
    $("#previewVideo").removeAttribute("src");
    setPositioning(false);
    updatePreviewStale();
    await refreshCacheInfo();
    toast("Video cache cleared. Clips are rebuilt on the next preview or export.");
  } catch (err) { showMessage("Could not clear the cache", err.message); }
  finally { btn.disabled = false; }
});

function setBusy(busy) {
  ["#btnNarrate", "#btnPreview", "#btnExport"].forEach((s) => ($(s).disabled = busy));
  $("#btnCancel").hidden = !busy;
  $("#progressText").classList.toggle("active", busy);
  if (busy) $("#progressFill").className = "progress-fill";
}
function setProgress(text, p) {
  $("#progressText").textContent = text;
  $("#progressFill").style.width = `${Math.round(p * 100)}%`;
}

$("#btnNarrate").addEventListener("click", () => startJob("narrate"));
$("#btnPreview").addEventListener("click", () => startJob("preview"));
$("#btnExport").addEventListener("click", () => startJob("export"));
$("#btnCancel").addEventListener("click", () => {
  if (state.job) { api(`/api/jobs/${state.job.id}/cancel`, {}); setProgress("Cancelling…", 0); }
});

/* ---------------------------------------------------------------- projects */
/* Scripts written by an AI often carry "Visual:" / "Visual Prompt:" image notes and a "Narration:" label in the
   narration. Those must never be spoken or captioned: keep only the narration, and move the image notes into the
   scene's image prompt (only when it has none yet) so image generation still gets them. Returns true if changed. */
/* ---- scene text: Narration (spoken) / Visual and Characters (for the image only, never narrated) ----
   Recognises "Visual — …", "Visual: …", "**Visual** — …", a "**Visual**" heading on its own line (same for
   Characters / Cast), and drops "Narration" labels. Text before any label is narration. */
const NOTE_LABEL = /^\s*(?:[-*>#]+\s*)?[*_]*\s*(narration|visuals?|visual\s+(?:prompt|description)|image\s+prompt|scene\s+visual|what\s+to\s+show|characters?|cast)\s*[*_]*\s*(?:[:—–]|-(?=\s)|$)\s*[*_]*\s*(.*)$/i;
function splitSceneText(text) {
  const out = { narration: [], visual: [], characters: [] };
  let part = "narration", found = false;
  for (const line of (text || "").replace(/\r/g, "").split("\n")) {
    const m = NOTE_LABEL.exec(line);
    if (m) {
      found = true;
      const label = m[1].toLowerCase();
      part = label === "narration" ? "narration" : /^(characters?|cast)$/.test(label) ? "characters" : "visual";
      if (m[2].trim()) out[part].push(m[2].trim());
    } else out[part].push(line);
  }
  const join = (lines) => lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { found, narration: join(out.narration), visual: join(out.visual),
    characters: out.characters.map((l) => l.trim()).filter(Boolean).join(", ") };
}
/* Move Visual / Characters text out of a scene's narration into their own fields. True if anything moved. */
function separateNotes(sc) {
  // Pasted Markdown leaves lone "\" line breaks ("\" + newline): the narrator must never see them.
  const strayBs = (s) => (s || "").replace(/\\[ \t]*(?=\r?\n|$)/g, "").replace(/^\s+/, "");
  let tidied = false;
  for (const f of ["script", "visual"]) {
    if (!/\\[ \t]*(\r?\n|$)/.test(sc[f] || "")) continue;
    sc[f] = strayBs(sc[f]); tidied = true;
  }
  const r = splitSceneText(sc.script || "");
  if (!r.found) return tidied;
  const add = (old, extra, sep) => [old, extra].map((x) => (x || "").trim()).filter(Boolean).join(sep);
  sc.script = r.narration;
  if (r.visual) sc.visual = add(sc.visual, r.visual, "\n");
  if (r.characters) sc.characters = add(sc.characters, r.characters, ", ");
  return true;
}

function loadProject(project, path) {
  bulk_sel.ids.clear(); bulk_sel.anchor = null;
  state.project = project;
  const given = project.settings || {};
  state.project.settings = {};
  for (const k of Object.keys(STATUS.defaults)) state.project.settings[k] = { ...clone(STATUS.defaults[k]), ...(given[k] || {}) };
  // Older projects used "auto"/"blur"; contain keeps the whole picture.
  if (!["contain", "cover"].includes(state.project.settings.motion.fit)) state.project.settings.motion.fit = "contain";
  state.project.scenes.forEach((sc) => { sc.id ||= uid(); sc.motion ||= "default"; sc.script ??= ""; });
  const cleaned = state.project.scenes.filter(separateNotes).length;
  if (cleaned) queueMicrotask(() => {   // after the caller's markClean(): this change still needs saving
    markDirty();
    toast(`Moved the Visual / Characters text of ${cleaned} scene${cleaned === 1 ? "" : "s"} out of the narration. Save to keep it.`);
  });
  state.path = path || null;
  state.preview = { url: null, sig: null };
  $("#previewVideo").removeAttribute("src");
  setPositioning(false);
  settingsToUI();
  renderScenes();
  updatePreviewStale();
  checkImages();
  if (typeof loadEpisodeContext === "function") loadEpisodeContext();
}

async function checkImages() {
  const paths = state.project.scenes.map((s) => s.image).filter(Boolean);
  if (!paths.length) { state.missing.clear(); updateBanner(); return; }
  const r = await api("/api/check_images", { paths });
  const fixes = r.relinked || {};
  // Images found again in this app's media folder (app copied to another PC / folder renamed).
  state.project.scenes.forEach((sc) => { if (fixes[sc.image]) sc.image = fixes[sc.image]; });
  state.missing = new Set(r.missing);
  updateBanner();
  if (r.missing.length || Object.keys(fixes).length) renderScenes();
  if (Object.keys(fixes).length) markDirty();
}

function updateBanner() {
  const n = state.project.scenes.filter((s) => s.image && state.missing.has(s.image)).length;
  const b = $("#banner");
  b.hidden = !n;
  b.textContent = n ? `⚠ ${n} scene image${n === 1 ? " is" : "s are"} missing (moved or deleted). Click the red thumbnail${n === 1 ? "" : "s"} to locate a replacement.` : "";
}

async function saveProject(saveAs = false) {
  try {
    const r = await api("/api/project/save", { project: state.project, path: state.path, save_as: saveAs });
    if (!r.path) return;
    state.path = r.path;
    markClean();
    toast(`Saved ${r.path}`);
  } catch (e) { showMessage("Save failed", e.message); }
}

$("#btnSave").addEventListener("click", () => saveProject(false));
$("#btnSaveAs").addEventListener("click", () => saveProject(true));
$("#btnOpen").addEventListener("click", async () => {
  if (state.dirty && !(await confirmBox("Open another project?", "You have unsaved changes in this project.", "Discard and open"))) return;
  try {
    const r = await api("/api/project/open", {});
    if (!r.path) return;
    loadProject(r.project, r.path);
    markClean();
    toast(r.relinked ? `Opened ${r.path} (found ${r.relinked} moved image${r.relinked === 1 ? "" : "s"})` : `Opened ${r.path}`);
  } catch (e) { showMessage("Could not open project", e.message); }
});
$("#btnNew").addEventListener("click", async () => {
  if (state.dirty && !(await confirmBox("Start a new project?", "You have unsaved changes in this project.", "Discard and start new"))) return;
  loadProject(newProject(), null);
  markClean();
});
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveProject(e.shiftKey); }
});
window.addEventListener("beforeunload", () => scheduleAutosave());

/* ---------------------------------------------------------------- add / drop */
$("#addImages").addEventListener("change", (e) => { if (e.target.files.length) addImagesAsScenes(e.target.files); e.target.value = ""; });
$("#btnAddEmpty").addEventListener("click", () => {
  state.project.scenes.push({ id: uid(), image: "", image_name: "", script: "", motion: "default" });
  markDirty(); renderScenes();
  list.lastElementChild?.querySelector(".script")?.focus();
});
const pane = $(".scenes-pane"), dz = $("#dropzone");
pane.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); dz.classList.add("over"); } });
pane.addEventListener("dragleave", (e) => { if (!pane.contains(e.relatedTarget)) dz.classList.remove("over"); });
pane.addEventListener("drop", (e) => {
  dz.classList.remove("over");
  if (e.dataTransfer.files.length) { e.preventDefault(); addImagesAsScenes(e.dataTransfer.files); }
});

/* ---------------------------------------------------------------- bulk import */
const bulk = { images: [], pairs: [] };

function parseScripts(text) {
  const lines = text.replace(/\r/g, "").split("\n");
  const marker = /^\s*(?:#{1,6}\s*)?[*_]*\s*(?:scene|shot|slide)\s*#?\s*(\d+)\s*[*_]*\s*(?:[:.)\-–—]\s*[*_]*\s*(.*))?$/i;
  const bracket = /^\s*\[(\d+)\]\s*(.*)$/;
  const separator = /^\s*(?:-{3,}|={3,}|\*{3,})\s*$/;
  let blocks = [], cur = null, numbered = false, separated = false;
  const push = () => { if (cur) blocks.push(cur); cur = null; };
  for (const line of lines) {
    const m = line.match(marker) || line.match(bracket);
    if (m) { push(); cur = { number: +m[1], lines: m[2] ? [m[2]] : [] }; numbered = true; continue; }
    if (separator.test(line)) { push(); separated = true; continue; }
    if (!cur) cur = { number: null, lines: [] };
    cur.lines.push(line);
  }
  push();
  if (numbered) {
    // Ignore a title or notes written before the first "SCENE 1" marker.
    const first = blocks.findIndex((b) => b.number !== null);
    blocks = blocks.slice(first);
  } else if (!separated) {
    blocks = text.replace(/\r/g, "").split(/\n\s*\n/).map((t) => ({ number: null, lines: t.split("\n") }));
  }
  return blocks.map(finishBlock).filter((b) => b.script || b.image);
}

function finishBlock(b) {
  let image = null;
  const kept = [];
  for (const l of b.lines) {
    const im = l.match(/^\s*(?:image|img|picture|file)\s*:\s*(.+?)\s*$/i);
    if (im) { image = im[1].replace(/^["']|["']$/g, ""); continue; }
    const label = l.match(/^\s*(?:narration|script|voice\s?over|vo)\s*:\s*(.*)$/i);
    if (label) { if (label[1]) kept.push(label[1]); continue; }
    kept.push(l);
  }
  let script = kept.join("\n").trim().replace(/\n{3,}/g, "\n\n");
  // A narration wrapped in one pair of quotes (as in "Narration: "...""): the quotes are just delimiters.
  const q = script.match(/^["“]([\s\S]*)["”]$/);
  if (q && !/["“”]/.test(q[1])) script = q[1].trim();
  return { number: b.number, image, script };
}

function firstNumber(name) {
  const m = name.replace(/\.[^.]+$/, "").match(/\d+/);
  return m ? +m[0] : null;
}

function matchPairs(blocks, images) {
  const used = new Set();
  const pairs = blocks.map((b) => ({ script: b.script, number: b.number, hint: b.image, image: null }));
  const stem = (n) => n.toLowerCase().replace(/\.[^.]+$/, "");
  for (const p of pairs) {          // 1. "Image: scene_01.png" lines
    if (!p.hint) continue;
    const idx = images.findIndex((im, k) => !used.has(k) && (im.name.toLowerCase() === p.hint.toLowerCase() || stem(im.name) === stem(p.hint)));
    if (idx >= 0) { p.image = idx; used.add(idx); }
  }
  const nums = images.map((im) => firstNumber(im.name));
  const unique = nums.every((n) => n !== null) && new Set(nums).size === nums.length;
  if (unique) {                     // 2. "SCENE 3" -> scene_03.png
    for (const p of pairs) {
      if (p.image !== null || p.number === null) continue;
      const idx = nums.findIndex((n, k) => n === p.number && !used.has(k));
      if (idx >= 0) { p.image = idx; used.add(idx); }
    }
  }
  for (const p of pairs) {          // 3. everything else in order
    if (p.image !== null) continue;
    const idx = images.findIndex((_, k) => !used.has(k));
    if (idx >= 0) { p.image = idx; used.add(idx); }
  }
  images.forEach((_, k) => { if (!used.has(k)) pairs.push({ script: "", number: null, image: k }); });
  return pairs;
}

function rematch() {
  bulk.pairs = matchPairs(parseScripts($("#bulkText").value), bulk.images);
  renderPairs();
}

function renderPairs() {
  const box = $("#pairList");
  box.innerHTML = "";
  if (!bulk.pairs.length) {
    box.innerHTML = `<div class="empty-pairs">Choose images and paste scripts — the pairing appears here.</div>`;
  }
  const opts = (sel) => `<option value="">(no image)</option>` + bulk.images.map((im, k) =>
    `<option value="${k}" ${k === sel ? "selected" : ""}>${im.name}</option>`).join("");
  bulk.pairs.forEach((p, i) => {
    const row = document.createElement("div");
    row.className = "pair" + (p.image === null || !p.script.trim() ? " warn" : "");
    const im = p.image !== null ? bulk.images[p.image] : null;
    row.innerHTML = `<span class="num">${i + 1}</span>
      ${im ? `<img src="${imgUrl(im.path)}" alt="">` : `<img alt="">`}
      <select>${opts(p.image)}</select>
      <textarea placeholder="(no script — add one here or later)"></textarea>`;
    $("textarea", row).value = p.script;
    $("textarea", row).addEventListener("input", (e) => { p.script = e.target.value; summarize(); });
    $("select", row).addEventListener("change", (e) => { p.image = e.target.value === "" ? null : +e.target.value; renderPairs(); });
    box.appendChild(row);
  });
  summarize();
}

function summarize() {
  const p = bulk.pairs;
  const noImg = p.filter((x) => x.image === null).length, noScript = p.filter((x) => !x.script.trim()).length;
  const imgCounts = {};
  p.forEach((x) => { if (x.image !== null) imgCounts[x.image] = (imgCounts[x.image] || 0) + 1; });
  const dup = Object.values(imgCounts).filter((c) => c > 1).length;
  const notes = [`${p.length} scenes`];
  if (noImg) notes.push(`${noImg} without image`);
  if (noScript) notes.push(`${noScript} without script`);
  if (dup) notes.push(`${dup} image${dup === 1 ? "" : "s"} used twice`);
  $("#pairSummary").textContent = p.length ? notes.join(" · ") : "";
  $("#bulkAdd").textContent = `Add ${p.length} scene${p.length === 1 ? "" : "s"}`;
  $("#bulkAdd").disabled = !p.length;
}

$("#btnBulk").addEventListener("click", () => {
  bulk.images = []; bulk.pairs = [];
  $("#bulkText").value = ""; $("#bulkImgCount").textContent = "No images yet";
  $("#bulkReplace").checked = false;
  renderPairs();
  $("#bulkModal").hidden = false;
});
async function bulkAddImages(files) {
  try {
    bulk.images = (await uploadFiles(files)).sort(naturalSort);
    $("#bulkImgCount").textContent = `${bulk.images.length} images: ${bulk.images.map((i) => i.name).join(", ")}`;
    rematch();
  } catch (e) { showMessage("Could not load images", e.message); }
}
$("#bulkImages").addEventListener("change", (e) => { if (e.target.files.length) bulkAddImages(e.target.files); e.target.value = ""; });
const bulkDrop = $("#bulkDrop");
bulkDrop.addEventListener("dragover", (e) => { e.preventDefault(); bulkDrop.classList.add("over"); });
bulkDrop.addEventListener("dragleave", () => bulkDrop.classList.remove("over"));
bulkDrop.addEventListener("drop", (e) => { e.preventDefault(); bulkDrop.classList.remove("over"); if (e.dataTransfer.files.length) bulkAddImages(e.dataTransfer.files); });
let rematchTimer = null;
$("#bulkText").addEventListener("input", () => { clearTimeout(rematchTimer); rematchTimer = setTimeout(rematch, 250); });
$("#bulkAdd").addEventListener("click", () => {
  const scenes = bulk.pairs.map((p) => {
    const im = p.image !== null ? bulk.images[p.image] : null;
    const sc = { id: uid(), image: im ? im.path : "", image_name: im ? im.name : "", script: p.script.trim(), motion: "default" };
    separateNotes(sc);
    return sc;
  });
  if ($("#bulkReplace").checked) state.project.scenes = scenes;
  else state.project.scenes.push(...scenes);
  $("#bulkModal").hidden = true;
  markDirty(); renderScenes();
  toast(`Added ${scenes.length} scenes. Click Generate narration when you're ready.`);
});

/* ---------------------------------------------------------------- scene images (ChatGPT via Codex) */
const ig = { status: null, modalIndex: null, shotIdx: 0, attempts: [], chosen: null, job: null, bulk: null, bagScans: {}, layoutScans: {}, focusCrops: {}, looks: {} };
const IG = () => S().imagegen;

async function refreshImageStatus(force = false) {
  const box = $("#igStatus");
  try {
    ig.status = await api(`/api/imagegen/status${force ? "?force=true" : ""}`);
  } catch (e) { ig.status = { ready: false, message: e.message }; }
  box.classList.toggle("ok", ig.status.ready);
  box.classList.toggle("bad", !ig.status.ready);
  $("#igStatusText").textContent = ig.status.ready ? `Connected — ${ig.status.message}` : ig.status.message;
  return ig.status;
}
$("#btnIgCheck").addEventListener("click", () => { refreshImageStatus(true); loadImageModels(true); });

async function loadImageModels(force = false) {
  const sel = $("#igModel");
  try {
    const r = await api(`/api/imagegen/models${force ? "?force=true" : ""}`);
    sel.innerHTML = `<option value="">Codex default${r.default ? ` (${escapeHtml(r.default)})` : ""}</option>` +
      r.models.map((m) => `<option value="${escapeHtml(m.slug)}">${escapeHtml(m.name)}</option>`).join("");
    sel.value = r.chosen || "";
    sel.disabled = !r.models.length;
  } catch { sel.disabled = true; }
}
$("#igModel").addEventListener("change", async (e) => {
  try {
    const r = await api("/api/imagegen/model", { model: e.target.value });
    const name = e.target.selectedOptions[0]?.textContent || "Codex default";
    toast(r.chosen ? `Scene images will use ${name}.` : "Scene images will use the Codex default model.");
  } catch (err) { showMessage("Could not change the model", err.message); loadImageModels(); }
});


/* Characters + art style shared by every project ("series style", saved in series_style.json). */
let SERIES = { characters: [] };
let seriesTimer = null;
function saveSeries() {
  clearTimeout(seriesTimer);
  seriesTimer = setTimeout(() => api("/api/series_style", SERIES).catch((e) => toast("Could not save the art style: " + e.message)), 400);
}
async function loadSeries() {
  try { SERIES = await api("/api/series_style"); } catch { /* keep defaults */ }
  renderSeries();
}

function refThumb(path, onRemove) {
  const d = document.createElement("div");
  d.className = "ig-ref";
  d.innerHTML = `<img src="${imgUrl(path)}" alt=""><button title="Remove">✕</button>`;
  d.querySelector("button").onclick = onRemove;
  return d;
}

function renderSeries() {
  const list = $("#igCharacters");
  list.innerHTML = "";
  if (!SERIES.characters.length) list.innerHTML = `<div class="muted small">No characters yet. Add your main character with one or two pictures of how they look.</div>`;
  SERIES.characters.forEach((c, ci) => {
    const el = document.createElement("div");
    el.className = "ig-char" + (c.main ? " main" : "");
    el.innerHTML = `<div class="ig-char-imgs"></div>
      <div class="ig-char-fields">
        <input class="c-name" placeholder="Name, e.g. Mr. Sidequest" spellcheck="false">
        <input class="c-desc" placeholder="Look, e.g. stickman, round white head, green hoodie, brown cap">
        <label class="toggle"><input type="checkbox" class="c-main"> Main character (in every scene)</label>
      </div>
      <button class="icon-btn" title="Remove this character">✕</button>`;
    const imgs = el.querySelector(".ig-char-imgs");
    c.images.forEach((p, ii) => imgs.appendChild(refThumb(p, () => { c.images.splice(ii, 1); saveSeries(); renderSeries(); })));
    if (c.images.length < 2) {
      const add = document.createElement("label");
      add.className = "ig-ref-add"; add.title = "Add a picture of this character";
      add.innerHTML = `+<input type="file" accept=".png,.jpg,.jpeg,.webp" multiple hidden>`;
      add.querySelector("input").onchange = async (e) => {
        try { const up = await uploadFiles(e.target.files); c.images = [...c.images, ...up.map((u) => u.path)].slice(0, 2); saveSeries(); renderSeries(); }
        catch (err) { showMessage("Could not add the picture", err.message); }
      };
      imgs.appendChild(add);
    }
    const name = el.querySelector(".c-name"), desc = el.querySelector(".c-desc"), main = el.querySelector(".c-main");
    name.value = c.name; desc.value = c.description; main.checked = !!c.main;
    name.oninput = () => { c.name = name.value; saveSeries(); };
    desc.oninput = () => { c.description = desc.value; saveSeries(); };
    main.onchange = () => { SERIES.characters.forEach((o) => { o.main = o === c ? main.checked : false; }); saveSeries(); renderSeries(); };
    el.querySelector(".icon-btn").onclick = () => { SERIES.characters.splice(ci, 1); saveSeries(); renderSeries(); };
    list.appendChild(el);
  });
}
/* Art style = the images in the artstyle folder (+ optional artstyle/rules.txt). */
let ART = { images: [], rules: [], style: "", avoid: "", folder: "" };
async function loadArtStyle() {
  try { ART = await api("/api/artstyle"); } catch { /* keep the last known state */ }
  const box = $("#artThumbs");
  box.innerHTML = "";
  ART.images.slice(0, 8).forEach((p) => {
    const d = document.createElement("div");
    d.className = "ig-ref";
    d.innerHTML = `<img src="${imgUrl(p)}" alt="" title="${p.split(/[\\/]/).pop().replace(/"/g, "")}">`;
    box.appendChild(d);
  });
  if (ART.images.length > 8) box.insertAdjacentHTML("beforeend", `<div class="more">+${ART.images.length - 8}</div>`);
  const n = ART.images.length;
  $("#artInfo").innerHTML = (n
    ? `<b>${n}</b> style image${n === 1 ? "" : "s"} in the <b>artstyle</b> folder — up to 3 are sent with each image, rotating through all of them.`
    : `No images yet. Put a few images with the look you want into the <b>artstyle</b> folder (<b>Open folder</b>), then <b>Refresh</b>.`) +
    (ART.rules.length ? ` · ${ART.rules.length} rule${ART.rules.length === 1 ? "" : "s"} from rules.txt.` : " · Optional: add rules in artstyle\\rules.txt.");
  if (ig.modalIndex !== null && !$("#imgModal").hidden) updateImagePromptPreview();
}
$("#btnArtRefresh").addEventListener("click", loadArtStyle);
$("#btnArtOpen").addEventListener("click", () => api("/api/artstyle/open", {}));
window.addEventListener("focus", loadArtStyle);   // pick up images added in Explorer when you come back

/* ---- background music: one file, looped under the narration for the whole video ---- */
const musicPlayer = new Audio();
function updateMusicUI() {
  const m = S().music, name = $("#mName");
  name.textContent = m.file ? (m.name || m.file.split(/[\\/]/).pop()) : "No music chosen";
  name.classList.toggle("set", !!m.file); name.title = m.file || "";
  $("#btnMusicPlay").hidden = $("#btnMusicClear").hidden = !m.file;
  if (!m.file || musicPlayer.dataset.file !== m.file) stopMusic();
}
function stopMusic() { musicPlayer.pause(); $("#btnMusicPlay").textContent = "▶"; }
musicPlayer.addEventListener("ended", stopMusic);
$("#btnMusicPick").addEventListener("click", async () => {
  try {
    const r = await api("/api/music/pick", {});
    if (!r.path) return;
    Object.assign(S().music, { file: r.path, name: r.name, enabled: true });
    settingsToUI(); markDirty();
    toast(`Background music: ${r.name}`);
  } catch (e) { showMessage("Can't use that music", e.message); }
});
$("#btnMusicPlay").addEventListener("click", () => {
  const m = S().music;
  if (!musicPlayer.paused) return stopMusic();
  if (musicPlayer.dataset.file !== m.file) {
    musicPlayer.src = `/api/music?path=${encodeURIComponent(m.file)}`;
    musicPlayer.dataset.file = m.file;
  }
  musicPlayer.volume = Math.max(0, Math.min(1, +m.volume / 100));
  musicPlayer.play().then(() => ($("#btnMusicPlay").textContent = "⏸"))
    .catch(() => showMessage("Can't play the music", "The music file was not found. Choose it again."));
});
$("#mVolume").addEventListener("input", (e) => { musicPlayer.volume = Math.max(0, Math.min(1, +e.target.value / 100)); });
$("#btnMusicClear").addEventListener("click", () => {
  Object.assign(S().music, { file: "", name: "", enabled: false });
  settingsToUI(); markDirty();
});

/* ---- previous episodes: story, last images and time of day carry over into this one ---- */
let EP = { chain: [] };          // newest first: [previous episode, the one before it, ...]
async function loadEpisodeContext() {
  const path = S().story?.continues_from || "";
  const name = $("#epName"), info = $("#epInfo");
  $("#btnEpClear").hidden = !path;
  if (!path) {
    EP = { chain: [] };
    name.textContent = "None — this is the first episode"; name.classList.remove("set"); info.hidden = true;
    return;
  }
  try {
    EP = await api("/api/episode/context", { path });
    const prev = EP.chain[0];
    name.textContent = prev.name; name.classList.add("set"); name.title = path;
    const images = prev.scenes.filter((x) => x.image).length;
    info.classList.remove("bad"); info.hidden = false;
    const n = prev.scenes.length;
    info.textContent = `Uses its story, its last images and its time of day (${n} scene${n === 1 ? "" : "s"}, ${images} image${images === 1 ? "" : "s"})` +
      (EP.chain.length > 1 ? ` — and ${EP.chain.length - 1} episode${EP.chain.length > 2 ? "s" : ""} before it.` : ".");
  } catch (e) {
    EP = { chain: [] };
    name.textContent = path.split(/[\\/]/).pop(); name.classList.remove("set");
    info.hidden = false; info.classList.add("bad"); info.textContent = `⚠ ${e.message} Choose it again or clear it.`;
  }
}
$("#btnEpPick").addEventListener("click", async () => {
  try {
    const r = await api("/api/episode/pick", { current: state.path || "" });
    if (!r.path) return;
    S().story = { ...(S().story || {}), continues_from: r.path };
    markDirty(); await loadEpisodeContext();
    // The world carries over: a new episode starts where the last one left things.
    const world = EP.chain[0]?.world || "";
    if (world && !(S().story.world || "").trim()) { S().story.world = world; $("#epWorld").value = world; }
    toast(`This episode continues from “${r.name}”.`);
  } catch (e) { showMessage("Can't use that episode", e.message); }
});
$("#btnEpClear").addEventListener("click", async () => {
  S().story = { ...(S().story || {}), continues_from: "" };
  markDirty(); await loadEpisodeContext();
});

/* Scene k of this episode; negative k reaches back into the previous episode (-1 = its last scene). */
function sceneAt(k) {
  if (k >= 0) return state.project.scenes[k];
  const prev = EP.chain[0]?.scenes || [];
  return prev[prev.length + k];
}
function sceneLabel(k) {
  if (k >= 0) return `scene ${k + 1}`;
  const prev = EP.chain[0];
  return `the previous episode “${prev.name}”, scene ${prev.scenes.length + k + 1}`;
}

/* Up to `max` folder images for scene i, rotating so every image in the folder gets used. */
function styleExamples(i, max) {
  const imgs = bagsInStory(i) ? ART.images : ART.images.filter((p) => !(ig.bagScans[p] || []).length);
  if (imgs.length <= max) return imgs.slice();
  const start = (i * max) % imgs.length;
  return Array.from({ length: max }, (_, k) => imgs[(start + k) % imgs.length]);
}

$("#btnAddCharacter").addEventListener("click", () => {
  SERIES.characters.push({ id: uid(), name: "", description: "", main: !SERIES.characters.some((c) => c.main), images: [] });
  saveSeries(); renderSeries();
  $("#igCharacters").lastElementChild?.querySelector(".c-name")?.focus();
});

function defaultScenePrompt(sc) {
  if ((sc.image_prompt || "").trim()) return sc.image_prompt.trim();
  const parts = [`Illustrate this moment of the story:\n${(sc.script || "").trim()}`];
  if ((sc.visual || "").trim()) parts.push(`What to show:\n${sc.visual.trim()}`);
  if ((sc.characters || "").trim()) parts.push(`Characters in this shot: ${sc.characters.trim()}`);
  return parts.join("\n\n");
}

const usableCharacters = () => SERIES.characters.filter((c) => (c.name || "").trim() || c.images.length);
function nameMentioned(text, name) {
  const t = ` ${text.toLowerCase()} `;
  if (name && t.includes(name.toLowerCase())) return true;
  return (name || "").split(/\s+/).some((w) => w.replace(/\W/g, "").length > 3 && new RegExp(`\\b${w.replace(/\W/g, "")}\\b`, "i").test(t));
}
/* Which characters appear: a per-scene choice if the user made one, else main + names in the narration. */
function sceneCharacters(i, promptText) {
  const sc = state.project.scenes[i], chars = usableCharacters();
  if (Array.isArray(sc.image_characters)) return chars.filter((c) => sc.image_characters.includes(c.id));
  // The scene's Characters field is the cast list for its picture: exactly those people.
  if ((sc.characters || "").trim()) return chars.filter((c) => (c.name || "").trim() && nameMentioned(sc.characters, c.name));
  const text = `${promptText ?? ""} ${sc.script || ""}`;
  // The main character is the narrator ("you"/"I"): left out of shots that neither address nor name them.
  const narrator = /\b(you|your|yours|yourself|i|me|my|we|us|our)\b/i.test(text);
  const seen = visibleText(promptText ?? "", sc);
  return chars.filter((c) => (c.main && narrator) || nameMentioned(text, c.name) || groupMentioned(seen, c));
}
/* The part of a scene that says what is IN the picture, for group sheets (the infected, students…): the
   "What to show" text, minus sentences about things not shown — "keep the infected outside", "remembering that
   infected were on the stairs", "Do not show any zombie". The narration names groups that aren't on screen all the time. */
const NOT_SHOWN = /\b(do not|don't|does not|doesn't|never|no longer|not visible|not shown|without|instead of|remember\w*|recall\w*|think\w*|worr\w*|wonder\w*|fear\w*|imagin\w*|keep\w* (?:the |them )?\w* ?(?:out|outside|away|back)|other side|behind (?:the|that) (?:door|wall|gate)|beyond (?:the|that) door|on the stair\w*|gone|left the|disappear\w*)\b/i;
function visibleText(promptText, sc) {
  const m = /What to show:\s*([\s\S]*?)(?:\n\s*\n[A-Z][^\n]*:|$)/.exec(promptText);
  const shown = m ? m[1] : (sc.visual || "").trim() ? sc.visual : promptText;
  return sentencesOf(shown).filter((s) => !NOT_SHOWN.test(s)).join(" ");
}
/* A sheet for a GROUP of unnamed people (every student in the school uniform, the infected…), not one person:
   named like a group, or described as "A type, not one person". */
const GROUP_NAME = /^(students?|pupils|classmates|kids|teens|crowds?|extras|people|civilians|teachers|staff|workers|employees|soldiers|guards|infected|zombies|rotten|undead|walkers)$/i;
const GROUP_WORDS = {
  student: /\b(students?|classmates?|pupils?|schoolkids|school ?(?:boys?|girls?)|teen(?:ager)?s|boys|girls|kids|crowds?|everyone|others|other people|people)\b/i,
  teacher: /\b(teachers?|staff|faculty)\b/i,
  infected: /\b(infected|zombies?|undead|rotten|walkers?|biters?|ghouls?)\b/i,
};
function isGroupChar(c) {
  return GROUP_NAME.test((c.name || "").trim()) || /^\s*a type\b/i.test(c.description || "");
}
function groupMentioned(text, c) {
  if (!isGroupChar(c)) return false;
  const n = (c.name || "").trim().toLowerCase();
  const key = /stud|pupil|class|kid|teen/.test(n) ? "student" : /teach|staff/.test(n) ? "teacher"
    : /infect|zomb|rot|undead|walk/.test(n) ? "infected" : "";
  if (key) return GROUP_WORDS[key].test(text);
  const stem = n.replace(/s$/, "");
  return stem.length > 2 && new RegExp(`\\b${stem.replace(/[^a-z0-9 _-]/g, "")}s?\\b`, "i").test(text);
}
/* Who is in scene i: the ones it names (or the per-scene pick), plus people from the last few scenes who are still
   with them — narration often stops naming someone who is standing right there ("you reach for the handle"). */
const CARRY_BACK = 3;
function presentCharacters(i, promptText) {
  const now = sceneCharacters(i, promptText), ids = new Set(now.map((c) => c.id)), carried = [];
  for (let k = i - 1; k >= Math.max(0, i - CARRY_BACK); k--) {
    // People from a scene somewhere else (the courtyard, when we're back in the classroom) aren't here.
    const there = placeOf(state.project.scenes[k]), here = placeOf(state.project.scenes[i]);
    if (there && here && there !== here) continue;
    for (const c of sceneCharacters(k, defaultScenePrompt(state.project.scenes[k]))) {   // narration + Visual + Characters
      if (!ids.has(c.id)) { ids.add(c.id); carried.push(c); }
    }
  }
  // A scene about other people (no "you", main not named) doesn't drag the main character in from earlier scenes.
  const out = mainAbsent(i, promptText) ? carried.filter((c) => !c.main) : carried;
  return { now, carried: out, all: [...now, ...out] };
}
/* A character whose sheet is an infected / zombie design (by name, description or the sheet's file name). */
const UNDEAD_RE = /\b(zombies?|infected|undead|rotten|rotting|ghouls?|creatures?|walkers?|mutants?|biters?|corpses?)\b/i;
function isUndeadChar(c) {
  const files = (c.images || []).map((f) => String(f).split(/[\\/]/).pop().replace(/^[0-9a-f]{16}_/, "").replace(/[_-]+/g, " "));
  return UNDEAD_RE.test(`${c.name || ""} ${c.description || ""} ${files.join(" ")}`);
}

/* When the story goes back to people or a place last shown more than two scenes ago (e.g. opening the door
   of the room the others stayed in), the latest image that showed them — the last two scenes don't. */
const PLACE_WORDS = /\b(bedroom|living room|kitchen|bathroom|basement|cellar|attic|garage|hall(?:way)?|landing|porch|yard|lobby|office|storeroom|back room|upstairs room|motel room|car)\b/gi;
function returnImage(i, promptText) {
  const ok = (k) => { const sc = state.project.scenes[k]; return sc && sc.image && !state.missing.has(sc.image); };
  const textOf = (k) => `${state.project.scenes[k].image_prompt || ""} ${state.project.scenes[k].script || ""}`.toLowerCase();
  const recent = [i - 1, i - 2].filter((k) => k >= 0);
  // A place this scene names that the last two scenes didn't.
  const places = [...new Set((`${promptText ?? ""} ${state.project.scenes[i].script || ""}`.toLowerCase().match(PLACE_WORDS) || []))]
    .filter((p) => !recent.some((k) => textOf(k).includes(p)));
  for (const p of places) {
    for (let k = i - 3; k >= 0; k--) if (ok(k) && textOf(k).includes(p)) return { at: k, why: `the ${p}` };
  }
  // Or people this scene names who weren't in the last two scenes: where they were when we last saw them.
  const recentIds = new Set(recent.flatMap((k) => sceneCharacters(k, state.project.scenes[k].image_prompt).map((c) => c.id)));
  let best = null;
  for (const c of sceneCharacters(i, promptText).filter((c) => !c.main && !recentIds.has(c.id))) {
    for (let k = i - 3; k >= 0; k--) {
      if (ok(k) && sceneCharacters(k, state.project.scenes[k].image_prompt).some((x) => x.id === c.id)) {
        if (!best || k > best.at) best = { at: k, why: (c.name || "").trim() };
        break;
      }
    }
  }
  return best;
}

/* The latest door the story opened, closed or locked, in this scene or the few before it, so the next shot keeps
   that door in the same state (open/closed, which way it swung, handle on the same edge). */
function doorState(i) {
  const main = usableCharacters().find((c) => c.main);
  let found = null;
  for (let k = Math.max(0, i - CARRY_BACK); k <= i; k++) {
    const sc = state.project.scenes[k];
    const prompt = (sc.image_prompt || "").replace(/^Illustrate this moment of the story:\s*/i, "");
    const texts = [sc.script || "", prompt.trim() === (sc.script || "").trim() ? "" : prompt];
    for (const t of texts) for (const s of t.split(/(?<=[.!?])\s+|\n+/)) {
      if (!/\bdoors?\b/i.test(s)) continue;
      let st = null;
      if (/\block\w*\b/i.test(s) && !/\bunlock/i.test(s)) st = "CLOSED and locked";
      else if (/\b(clos\w*|shut\w*|slam\w*)\b/i.test(s)) st = "CLOSED";
      else if (/\b(kick\w*|smash\w*|broke|break\w*|burst\w*|bust\w*|giv\w* way|gave way)\b/i.test(s)) st = "OPEN, forced in — it swung hard away from whoever broke it, into the space beyond";
      else if (/\bpush\w*\b/i.test(s)) st = "OPEN, PUSHED open — it swung AWAY from the person who pushed it, into the room beyond (not toward them)";
      else if (/\bpull\w*\b/i.test(s)) st = "OPEN, PULLED open — it swung TOWARD the person who pulled it";
      else if (/\b(open\w*|unlock\w*)\b/i.test(s) && !/\babout to open\b|\bbefore (?:you )?open/i.test(s)) st = "OPEN";
      if (!st) continue;
      const who = /\b(you|your)\b/i.test(s) ? (main?.name || "the main character").trim()
        : (usableCharacters().find((c) => !c.main && nameMentioned(s, c.name))?.name || "").trim();
      found = { at: k, sentence: s.trim(), state: st, who };
    }
  }
  return found;
}

const MAX_REFS = 5;   // ChatGPT's image tool rejects requests with more than five reference images

/* The attached images, in order, with a line explaining each one to ChatGPT. Every character in the
   scene keeps one slot; style examples and previous scenes share the rest. */
function referencePlan(i, promptText, shotIdx = 0) {
  const files = [], lines = [];
  const usable = (paths) => paths.filter((p) => p && !state.missing.has(p));
  const add = (paths, describe) => {
    const ok = usable(paths).slice(0, MAX_REFS - files.length);
    if (!ok.length) return;
    const a = files.length + 1, b = files.length + ok.length;
    files.push(...ok);
    lines.push(`${a === b ? `Image ${a}` : `Images ${a}–${b}`}: ${describe}`);
  };
  const ok = (sc) => sc && sc.image && !state.missing.has(sc.image);
  const prev = sceneAt(i - 1), prev2 = sceneAt(i - 2);
  if (continuesPrevious(i, shotIdx)) {
    // Image 1 is the picture being edited; the sheets of the people this scene names only keep their faces right.
    const anchors = editAnchors(i);
    if (anchors.back) add(anchors.list.map((a) => a.img), `the last time${anchors.list.length > 1 ? "s" : ""} the story was in this ` +
      `place — the ${anchors.place} (${anchors.list.map((a) => sceneLabel(a.at)).join(" and ")}). Use ${anchors.list.length > 1 ? "them" : "it"} ` +
      "for the place: its layout, furniture, windows, doors and what is seen through them (see SAME PLACE).");
    // …but its light is old: the scene just before shows how dark it is now.
    if (anchors.back && ok(prev)) add([prev.image], `the scene just before (${sceneLabel(i - 1)}) — ONLY for the sky, light, ` +
      "darkness, colors and time of day right now (see LIGHT AND TIME OF DAY). Not for the place, layout or positions.");
    else if (!anchors.back) add([prev.image], `the PREVIOUS SCENE (${sceneLabel(i - 1)}) — the picture this scene continues from (see SAME PLACE, SAME POSITIONS).`);
    // Everyone in the picture gets their sheet: the people this scene names first, then the ones still there from
    // the last scenes. Faces come from the sheets, never from Image 1 (copying the last image makes faces drift).
    const rank = (c) => (c.main ? 0 : isGroupChar(c) ? 1 : 2);   // main, then group sheets (uniforms), then the rest
    const people = presentCharacters(i, promptText).all.filter((c) => usable(c.images).length && (c.name || "").trim())
      .map((c, n) => [c, n]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([c]) => c);
    const room = MAX_REFS - files.length;     // slots left after the place image(s)
    const single = people.length > room ? people.slice(0, room - 1) : people;
    const grouped = people.length > room ? people.slice(room - 1, room + 5) : [];
    for (const c of single) {
      const name = c.name.trim();
      if (isGroupChar(c)) { add([usable(c.images)[0]], groupRefLine(c)); continue; }
      add([usable(c.images)[0]], `CHARACTER SHEET of "${name}" — ${name}'s face (eye shape and size, eyebrows, mouth), ` +
        `hair, skin and clothes come from this sheet, NOT from Image 1. If Image 1 drew ${name} differently (for example ` +
        "bigger or rounder eyes, other colors), that was a mistake — correct it. It never changes where anyone is.");
    }
    if (grouped.length) {
      const n = files.length + 1;
      files.push({ grid: grouped.map((c) => usable(c.images)[0]) });
      lines.push(`Image ${n}: a GRID of CHARACTER SHEETS, one per cell, read left to right, top to bottom ` +
        `(${grouped.length > 4 ? 3 : 2} per row): ${grouped.map((c, k) => `cell ${k + 1} = "${c.name.trim()}"`).join("; ")}. ` +
        "Each person's face, eye shape, hair and clothes come from their cell, NOT from Image 1.");
    }
    return { files, lines };
  }
  // An extra shot of a scene is anchored on that scene's shot 1 (the same moment), instead of the previous scenes.
  const rev = reverseShot(i, promptText, shotIdx);
  const revCrop = rev && rev.crop ? rev.crop : "";
  // An extra shot ALWAYS gets its shot 1 picture, even when it's a front view (the crop of the main character is
  // then added for their look). Without it, every "copy shot 1" rule pointed at an image ChatGPT never saw.
  const anchor = shotIdx > 0 && ok(state.project.scenes[i]);
  const continuity = !anchor && !revCrop && IG().continuity !== false && ok(prev);
  if (revCrop) add([revCrop], `the MAIN CHARACTER, cut out of ${shotIdx > 0 ? "shot 1 of this scene" : `the previous scene (${sceneLabel(i - 1)})`}. ` +
    "Use it for exactly how they look — face, hair, hat, clothes, colors, body design — and for the series' drawing " +
    "style. It shows them from the old camera position; ignore that angle and the bits of background in it.");
  // Who gets a reference: the main character first, then in the order this scene mentions them (so a place named in
  // passing doesn't push out the people). Up to 3 slots for characters; in a crowded scene the 3rd slot is one grid
  // image holding up to 6 more character sheets (ChatGPT accepts only 5 images in total).
  const sceneText = `${promptText ?? ""} ${state.project.scenes[i]?.script || ""}`.toLowerCase();
  const firstMention = (c) => {
    const name = (c.name || "").toLowerCase().trim();
    const hits = [name, ...name.split(/\s+/).map((w) => w.replace(/\W/g, "")).filter((w) => w.length > 3)]
      .map((w) => (w ? sceneText.search(new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)) : -1)).filter((p) => p >= 0);
    return hits.length ? Math.min(...hits) : Infinity;
  };
  const seen = new Set();   // two entries sharing one picture (e.g. "entrance" and "barricade entrance") count once
  // People still there from the last scenes come after the ones this scene names.
  const present = presentCharacters(i, promptText), carriedIds = new Set(present.carried.map((c) => c.id));
  const ranked = present.all.filter((c) => usable(c.images).length)
    .map((c, n) => ({ c, key: [c.main ? 0 : isGroupChar(c) ? 0.3 : isUndeadChar(c) ? 0.5 : 1, carriedIds.has(c.id) ? 1 : 0, firstMention(c), n] }))
    .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2] || a.key[3] - b.key[3]).map((x) => x.c)
    .filter((c) => !seen.has(usable(c.images)[0]) && seen.add(usable(c.images)[0]));
  const chars = ranked.length > 3 ? ranked.slice(0, 2) : ranked;
  const grouped = ranked.length > 3 ? ranked.slice(2, 8) : [];
  const free = MAX_REFS - chars.length - (grouped.length ? 1 : 0);
  // Going back to people or a place from further back: their latest image takes the place of the 2nd previous scene,
  // as long as at least one style example still fits.
  const back = !anchor && IG().continuity !== false ? returnImage(i, promptText) : null;
  const backOk = !!back && ok(state.project.scenes[back.at]);
  const prevCount = continuity ? (free >= 4 && ok(prev2) && !backOk ? 2 : 1) : (revCrop ? 1 : 0);
  const backCount = backOk && free - prevCount >= 2 ? 1 : 0;
  const moody = !!(S().story?.world || "").trim();   // the episode's world text sets colors and mood
  if (anchor) add([state.project.scenes[i].image], `SHOT 1 of this same scene (${sceneLabel(i)}) — the EXACT SAME MOMENT ` +
    "you are drawing, seen from another camera. It is the master reference for everything: the same place and furniture " +
    "in the same layout, the same people in the same positions and poses (who stands where, who is left or right of whom), " +
    "the same clothes, hair, bags and things in their hands, the same lighting, time of day and level of mess or decay. " +
    "Only the camera changes (see CAMERA SHOT). Where other instructions mention the previous scene images, use this image." +
    (revCrop ? " This shot looks at the main character from the front, so the camera is turned around: do not copy " +
      "this picture's framing or turn anyone in it — but the world is the same one: the same sky, light, weather and " +
      "time of day, the same city skyline with the same SMOKE columns, fires and damage, the same rooftop, walls and " +
      "props, seen in the background from the new side." : ""));
  add(styleExamples(i, free - prevCount - backCount - (anchor ? 1 : 0)), "ART STYLE examples. Copy ONLY their drawing style — line work, character proportions, " +
    (moody ? "and the flat way shapes are colored and shaded (NOT their colors, brightness or cozy mood: those come from " +
      "THE WORLD RIGHT NOW)" : "color palette and shading") +
    " — so the new image looks like it comes from the same series. Do NOT copy their places, objects, " +
    "weather or how clean and normal things look: where we are and what state it is in come from the story.");
  // The two previous scenes (when there's room): the place, and how each person who already appeared looks.
  // Two, because the last shot may be a close-up (a phone, a face) that doesn't show everyone.
  if (continuity) {
    const earlier = prevCount === 2 ? [prev2.image] : [];
    add([...earlier, prev.image], `the PREVIOUS SCENE${earlier.length ? "S" : ""} (${earlier.length ? `${sceneLabel(i - 2)} and ` : ""}${sceneLabel(i - 1)}). ` +
      "They may show what the main character was looking at rather than where they are. Use them for continuity of the " +
      "place, layout and lighting (NOT their rendering: if they look shinier, wetter or more detailed than the ART STYLE " +
      "examples, that drift is a mistake — draw this image in the examples' flat finish), and to keep every named person " +
      "who already appeared looking THE SAME and holding the SAME things (weapons, tools, lights): same hairstyle, clothes, " +
      "accessories and colors (unless the narration says they changed) — BUT for anyone who also has a CHARACTER reference " +
      "image attached, that reference always wins: if an earlier image drew them with different clothes or hair, it was a " +
      "mistake, so correct it here instead of copying it. Unnamed people — infected, zombies, crowds, extras — " +
      "are only the same individuals while we are still in the same place; somewhere new, draw different ones (different " +
      "number, ages, clothes, hair, positions). If we are still in the same place, keep where it is: " +
      "the same floor of the building and the same view through its windows (a window that looked down over rooftops from " +
      "upstairs still does; a ground-floor window still shows the street at eye level). The basic body design comes from the ART STYLE " +
      "examples (if an earlier image drew someone in a different style, use the series style for them) — except for anyone " +
      "with a CHARACTER reference, whose face and hair always follow their reference. Do NOT copy their " +
      "camera angle, distance, framing or composition: this image is a completely new shot of the next moment — but a new " +
      "camera angle only changes the framing, never where the place is, what can be seen outside it, where the furniture " +
      "stands or which way it faces, or where each person is sitting or standing.");
  }
  if (backCount) add([state.project.scenes[back.at].image], `an EARLIER SCENE (${sceneLabel(back.at)}): the last time we saw ` +
    `${back.why} — this scene goes back to them. If this scene is in that same place (for example looking into that room ` +
    "through its door), use this image for that place's layout, furniture, windows and lighting, and for where the people " +
    "who stayed there were — it is what is on the other side now, so never draw it as an empty or dark space. Things may " +
    "have changed since (the story so far says what happened); the PREVIOUS SCENE images still decide where the main " +
    "character is standing. If this scene is somewhere else, use it only for how those people look. Do NOT copy its " +
    "camera angle, framing or poses.");
  // A second image per character only if slots are left over.
  let spare = MAX_REFS - files.length - chars.length - (grouped.length ? 1 : 0);
  if (grouped.length && files.length < MAX_REFS) {
    const n = files.length + 1, cols = grouped.length > 4 ? 3 : 2;
    files.push({ grid: grouped.map((c) => usable(c.images)[0]) });
    lines.push(`Image ${n}: a GRID of character references, one character per cell, read left to right, top to bottom ` +
      `(${cols} per row): ${grouped.map((c, k) => `cell ${k + 1} = "${(c.name || "").trim()}"${c.description ? ` (${c.description.trim()})` : ""}`).join("; ")}. ` +
      "Draw each of them exactly like their own cell: same clothes, colors, face, eye shape and hair. Use the cells ONLY for " +
      "how they look — never copy the grid, its layout, backgrounds, labels or poses.");
  }
  for (const c of chars) {
    const nm = (c.name || "the main character").trim();
    if (isGroupChar(c)) { add(usable(c.images).slice(0, 1), groupRefLine(c)); continue; }
    add(usable(c.images).slice(0, spare-- > 0 ? 2 : 1),`the character "${nm}"${c.description ? ` (${c.description.trim()})` : ""}. Draw ${nm} exactly like this: same design, body shape, clothes and colors (body size and build always follow the SCALE rule). ` +
      `${nm}'s FACE and HAIR come from this reference, not from the generic series face: copy the exact eye shape and size ` +
      "(e.g. tall ovals vs small dots), whether a mouth or nose is shown, the face proportions, and the hairstyle's shape, " +
      "volume, length and bangs. Keep them recognizable even when small in a wide shot — by their clothes, hat and hair colors, never by drawing them bigger than the distance allows." +
      "Use it ONLY for how they look: never copy its layout, background, labels, poses, or the way figures stand in a row. " +
      "Copy their DESIGN, not how the reference is rendered: if it is painted with wet shine, glossy highlights, rain or " +
      "fine texture, draw the same design in the series' flat, matte style. Its colors are lit by THIS scene's light: " +
      "the reference's brightness is not theirs to keep — in a dark place they are as dark as everything else. " +
      `POSE: the reference shows ${nm} in just ONE pose — do NOT repeat it. Choose ${nm}'s pose, stance, body angle, head ` +
      "turn and arm and leg positions from what they are doing in THIS scene (e.g. walking, lurking, turning, crouching, " +
      "lunging, standing still, seen from the side or behind, half hidden). If the scene doesn't say, pick a natural pose " +
      "that is clearly different from the reference's, and from the camera angle the reference uses. " +
      `${nm}'s own design wins over the general style rules: if the reference gives ${nm} an unusual feature (a huge or ` +
      "slit mouth, sharp teeth, claws, odd eyes, a monster body), always draw it exactly as shown whenever that part is " +
      "visible — it is the character's design, not an exaggerated face or gore, and must not be softened, shrunk or hidden. " +
      `If it shows many different people (a design sheet), they are examples of what ${nm} can look like: draw a varied, ` +
      "changing mix in that style — not the same figures, and not in the sheet's order.");
  }
  return { files, lines };
}

/* ---- camera shots: every scene is a NEW shot of the story (like the next cut in a film) ---- */
const SHOTS = {
  establishing: ["Wide establishing", "WIDE ESTABLISHING SHOT: show the whole place from a distance so the viewer understands where we are; characters are small in the frame."],
  medium: ["Medium", "MEDIUM SHOT: characters from the waist up, clearly showing what they are doing."],
  closeup: ["Close-up reaction", "CLOSE-UP: tight on a character's face and upper body. Show the emotion in the series' simple style — eyebrows, a small mouth shape and body language — never a huge open mouth or an exaggerated face."],
  ots: ["Over the shoulder", "OVER-THE-SHOULDER SHOT: from behind the main character's shoulder (partly visible in the foreground), looking at what they see; that subject is sharp and in focus."],
  pov: ["Point of view", "POINT-OF-VIEW SHOT: exactly what \"you\" see, filling the frame; the main character is not visible (at most their hands)."],
  action: ["Action", "ACTION SHOT: show the action clearly, characters caught mid-movement, camera slightly tilted; simple motion lines at most. Pull back far enough to see whole bodies and what they are hitting or breaking, so the size of everything stays readable."],
  low: ["Low angle", "LOW-ANGLE SHOT: camera low, looking up at the characters."],
  high: ["High angle", "HIGH-ANGLE SHOT: camera above looking down, showing the layout of the place and the characters smaller."],
  detail: ["Detail / insert", "DETAIL SHOT: a close view of the important object or small action from the narration. If THIS SCENE asks to show a person with it (e.g. \"you listening to the phone\"), that person is in the shot — at least head and shoulders, face visible — never only a hand."],
};
// No close-up here: a close-up only fits a reaction (see SHOT_CUES); picked at random it blows a creature or an
// action moment up into a giant torso filling the frame.
/* The shot asks to see the main character's face / reaction from the front. When the image it continues from
   showed them from behind, this is a REVERSE shot: ChatGPT gets only a crop of the character (how they look) plus
   the room described in words — given the whole previous picture, it keeps that background and spins the person. */
const FRONT_WORDS = /\b(front view|from the front|from in front|facing (?:the )?camera|face[- ]on|close[- ]?up|reaction|(?:his|her|their|your|[a-z]+'s) (?:face|expression)|facial expression|face visible)\b/i;
function reverseShot(i, promptText, shotIdx = 0) {
  const sc = state.project.scenes[i];
  if (!sc) return null;
  const text = shotIdx > 0 ? (promptText || "") : `${promptText || ""}\n${sc.visual || ""}`;
  if (!FRONT_WORDS.test(text)) return null;
  const anchorImg = shotIdx > 0 ? sc.image : (IG().continuity !== false && i > 0 ? sceneAt(i - 1)?.image : "");
  if (!anchorImg || state.missing.has(anchorImg)) return null;
  const crop = ig.focusCrops[anchorImg] || "";
  return { anchorImg, crop, layout: ig.layoutScans[anchorImg] || "" };
}
/* Rooms with rows of seats (classroom, lecture hall, office, bus…): everyone sits facing the same way. Image models
   turn the main character round to show their face, desk and all — in every prompt mode, from the first scene on. */
const SEATED_ROOM = /\b(class ?rooms?|lecture hall|desks?|seated|sitting (?:at|behind)|rows of (?:seats|chairs|desks)|auditorium|exam hall|bus|train|cinema|theater|theatre)\b/i;
function seatingRule(i, scenePrompt) {
  const sc = state.project.scenes[i] || {};
  const text = `${scenePrompt || ""}\n${sc.script || ""}\n${sc.visual || ""}`;
  if (!SEATED_ROOM.test(text) && placeOf(sc) !== "classroom") return "";
  return "SEATING (important): in a room with rows of desks or seats, every seat faces the same way — toward the " +
    "front (the board, screen or front of the room). EVERY seated person, the main character too, sits the right " +
    "way round: chair under them, desk in front of them, body facing the front exactly like everyone else. Never turn " +
    "anyone round to face the back of the room or the camera while the others face the front — not even to show " +
    "their face. When the camera looks toward the front of the room, seated people are seen from behind or from the " +
    "side; to show someone's face or reaction, they turn only their HEAD (for example toward the window, so we see " +
    "their profile), or the camera moves to the front of the room and then EVERYONE faces the camera together.";
}
/* WHERE EVERYONE IS — inside / outside / behind / under / on top of ANY thing (gate, door, window, car, bus, booth,
   room, table…), in any word order ("the entrance OUTSIDE" too). Sources: THIS SCENE's sentences that place someone,
   the rule that whoever bangs on something from an unstated side is outside trying to get in, and what the next two
   scenes say about the same things — so a scene that only *hears* the banging already puts the man where the next
   scene shows him. */
const POSITION_WORDS = /\b(inside|outside|indoors|outdoors|behind|beyond|in front of|across from|on the (?:other|far|near|outer|inner|[a-z]+) side|separat\w*|between|trapped|locked (?:in|out)|stuck (?:in|on|under)|hid(?:ing|es|den)|under(?:neath)?|beneath|on top of|atop|on the roof|climb\w* (?:over|onto|into|through)|through the|in(?:to)? (?:the|a|his|her|their) (?:car|bus|van|truck|train|taxi|vehicle|elevator|lift|booth|cage|closet|locker|room|building|house|shop|store|office|classroom|toilet|bathroom|stall))\b/i;
const PLACE_THINGS = /\b(gates?|entrances?|exits?|fences?|doors?|doorways?|windows?|glass|bars|railings?|walls?|barricades?|shutters?|cars?|bus(?:es)?|vans?|trucks?|trains?|taxis?|vehicles?|elevators?|lifts?|booths?|guard ?house|security (?:station|post)|cages?|closets?|lockers?|tables?|desks?|counters?|beds?|roofs?|rooftops?|stairs|stairwells?|hallways?|corridors?|classrooms?|courtyards?|streets?|buildings?|houses?|shops?|stores?|offices?|bathrooms?|toilets?)\b/gi;
const BANGING = /\b(bang|pound|knock|hammer|strik|hit|beat|slam|rattl|shak|claw|scratch|shov|kick|smash)\w*\b[^.!?\n]{0,60}\b(gates?|entrances?|doors?|fences?|windows?|glass|walls?|shutters?|barricades?|cars?|bus|vans?|booths?)\b/i;
const sentencesOf = (s) => (s || "").split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
const thingsIn = (s) => new Set(((s || "").match(PLACE_THINGS) || []).map((w) => w.toLowerCase().replace(/(?:es|s)$/, "")));
function barrierRule(i, scenePrompt) {
  const sc = state.project.scenes[i] || {};
  const text = scenePrompt || defaultScenePrompt(sc), all = `${text}\n${sc.script || ""}`;   // the prompt actually sent
  const placed = (s) => POSITION_WORDS.test(s) && (thingsIn(s).size > 0 || /\b(inside|outside|indoors|outdoors)\b/i.test(s));
  const lines = [...new Set(sentencesOf(text).filter(placed))];
  const banging = BANGING.test(all);
  // The next two scenes, about the same things: "GATE_ATTACKER stands outside the closed gate…", "… is on the school side".
  const mine = thingsIn(all), later = [];
  for (let k = i + 1; k <= i + 2 && k < state.project.scenes.length; k++) {
    const nx = state.project.scenes[k];
    for (const s of sentencesOf(`${nx.visual || ""}\n${nx.script || ""}`)) {
      if (!placed(s) || lines.includes(s) || later.includes(s)) continue;
      if ([...thingsIn(s)].some((w) => mine.has(w))) later.push(s);
    }
  }
  if (!lines.length && !banging && !later.length) return "";
  const out = ["INSIDE / OUTSIDE / WHICH SIDE (important — hard rules):"];
  if (lines.length) out.push(`THIS SCENE says: ${lines.map((s) => `“${s}”`).join(" ")}`);
  if (banging) out.push("Whoever is banging, hitting or pushing on a gate, door, window, wall or vehicle is on its OUTSIDE — " +
    "the street side, away from the school, building, room or vehicle — trying to get in, unless THIS SCENE says they " +
    "are inside or trapped. The closed gate, door or glass stands BETWEEN them and the inside: it is drawn in front of " +
    "them, and their feet stand on the ground beyond it, never on the courtyard, paving or floor on the inside.");
  if (later.length) out.push(`The next scenes say: ${later.slice(0, 5).map((s) => `“${s}”`).join(" ")} ` +
    "Anyone shown at those places in this image must already be exactly there, on exactly that side.");
  out.push("Every place word is literal, wherever it stands in the sentence (\"the entrance OUTSIDE\" = outside the " +
    "entrance): whoever is INSIDE something (a room, building, car, bus, booth, elevator, cage) is drawn inside it, with " +
    "its walls, windows or frame around them; whoever is OUTSIDE, BEHIND, BEYOND or on the OTHER SIDE of a gate, fence, " +
    "door, window, wall or barricade is on its FAR side — it stands between them and the near side, drawn IN FRONT of " +
    "them, and their feet are on the ground beyond it, never on the near side's floor or paving; whoever is UNDER, ON " +
    "or ON TOP OF something is drawn exactly there. Anyone on the near side (for example 'on the school side') has " +
    "nothing between them and the camera. Hands touching or hitting a barrier reach it from their own side. Moving " +
    "the camera never moves anyone to another side.");
  return out.join(" ");
}
/* "X, Y and Z are all pushing against the cabinet": with more people than fit side by side, the model lets the
   extras push the wall next to it, and draws the blocked door beside the object instead of behind it. */
const PUSH_OBJECTS = "cabinets?|lockers?|desks?|tables?|shel(?:f|ves)|bookcases?|bookshel(?:f|ves)|wardrobes?|dressers?|" +
  "fridges?|refrigerators?|vending machines?|sofas?|couch(?:es)?|beds?|crates?|boxes|chairs?|benches|pianos?|barricades?|doors?|gates?|carts?|cars?";
const PUSHING = new RegExp(`\\b(?:push|press|brac|lean|shov|hold|heave|heaving)\\w*\\b[^.!?\\n]{0,80}?\\b(?:against|on|into)\\s+(?:the\\s+|a\\s+|that\\s+)?` +
  `(?:same\\s+|heavy\\s+|tall\\s+|metal\\s+|wooden\\s+|old\\s+|large\\s+|big\\s+|maintenance\\s+|\\w+\\s+){0,3}(${PUSH_OBJECTS})\\b`, "i");
function pushRule(i, scenePrompt) {
  const sc = state.project.scenes[i] || {};
  const text = `${scenePrompt || ""}\n${sc.visual || ""}\n${sc.script || ""}`;
  // People pushing it — not "the cabinet is pressed against the door", where the object itself is the subject.
  const objWord = new RegExp(`\\b(${PUSH_OBJECTS})\\b`, "i");
  const said = [...new Set(sentencesOf(text).filter((s) => {
    const m = PUSHING.exec(s);
    return m && !objWord.test(s.slice(0, m.index));
  }))];
  // Only when several people push together — one person leaning on a door needs no rule.
  const NAMES = /\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b|\b[A-Z]{3,}\b/g;
  const group = said.filter((s) => new Set(s.match(NAMES) || []).size >= 2 ||
    /\b(all|everyone|everybody|together|group|several|two|three|four|five|six|seven|eight|both|they|we|you all)\b/i.test(s));
  if (!group.length) return "";
  said.sort((a, b) => group.includes(b) - group.includes(a));
  // "holding the cabinet against the door": the thing they push is the cabinet, not the door behind it.
  const m0 = PUSHING.exec(said[0]), held = objWord.exec(said[0].slice(m0.index, m0.index + m0[0].length - m0[1].length));
  const thing = (held ? held[1] : m0[1]).toLowerCase();
  const covered = new RegExp(`\\b(${PUSH_OBJECTS})\\b[^.!?\\n]{0,80}?\\b(against|in front of|blocking|covering)\\b[^.!?\\n]{0,30}?\\b(doors?|gates?|entrances?|windows?)\\b`, "i")
    .exec(text);
  const n = new Set(said[0].match(NAMES) || []).size, T = thing.toUpperCase();
  const who = n >= 2 ? `all ${n} of them` : "all of them";
  return "EVERYONE PUSHES THE SAME OBJECT (most important rule for this image — check every person before finishing): " +
    `THIS SCENE says ${said.slice(0, 2).map((s) => `“${s}”`).join(" ")} Every person named there has BOTH hands (or a ` +
    `shoulder) flat ON THE ${T} ITSELF — never on the wall, building, doorframe or anything else beside it, and never ` +
    `on empty air. POSITIONS: ${who} stand IN FRONT OF THE ${T}, inside its left and right edges — nobody's body or ` +
    `hands are past its left or right edge. The ${thing} is narrower than ${who} standing side by side, so they BUNCH ` +
    "UP into a tight, overlapping cluster, NOT a line: some crouch low with their hands on its lower half, the others " +
    "stand behind and between them, pressed against their backs, reaching over their shoulders and heads with their " +
    `hands on its upper half. Bodies overlap and partly hide each other. LEGS (check each person): everyone, front ` +
    "row and back row, stands on the rooftop floor on their OWN two legs and feet. The back row's legs are drawn " +
    "reaching all the way down to the ground in the gaps between and behind the front row's legs, with their shoes " +
    "visible on the floor — a crouching front-row person is too short to hide them. No upper body may float with " +
    "nothing under it; count the pairs of shoes on the ground: one pair per person. " +
    `A single-file row of people stretching ` +
    `sideways along the wall past the ${thing}'s edge is WRONG — whoever ends up beside it is pushing the wall. Keep the ` +
    `${thing} the size THIS SCENE describes (and as Image 1 shows it, if there is an Image 1); never widen it, stretch ` +
    "it into a long row or turn the wall next to it into more lockers to make room." +
    (covered ? ` The ${covered[1].toLowerCase()} is pressed against the ${covered[3].toLowerCase()}, so the ` +
      `${covered[3].toLowerCase()} is directly BEHIND it and hidden by it: it is never drawn next to it, uncovered, ` +
      "with the people pushing only the object beside it." : "");
}
// Visual text that already says where the camera is or what kind of shot it is.
const CAMERA_WORDS = /\b(camera|close[- ]?up|wide (?:interior |exterior )?(?:shot|view|angle)|medium shot|over[- ]the[- ]shoulder|high[- ]angle|low[- ]angle|point[- ]of[- ]view|pov|bird'?s[- ]eye|overhead (?:shot|view)|(?:view|seen|shot) from|[a-z]+[- ]level (?:view|shot)|(?:view|shot) of|establishing|aerial|(?:close|wide|medium|tight|long|full|action|reaction|two|group|tracking|side|front|rear|interior|exterior)(?:[- ][a-z]+)?[- ]shots?)\b/i;

/* The main character's name. A character marked "main" if there is one; otherwise the name written in CAPS
   (e.g. MOB) that the Visual text of "you" scenes uses most. */
function mainCharacterName() {
  const m = usableCharacters().find((c) => c.main);
  if (m && (m.name || "").trim()) return m.name.trim();
  const count = {};
  for (const s of state.project.scenes) {
    if (!YOU_WORDS.test(s.script || "")) continue;
    for (const w of `${s.visual || ""} ${s.characters || ""}`.match(/\b[A-Z][A-Z0-9_]{1,}\b/g) || []) {
      if (/^(PM|AM|POV|OTS|TV|ID|OK|US|UK)$/.test(w)) continue;
      count[w] = (count[w] || 0) + 1;
    }
  }
  const best = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= 2 ? best[0] : "";
}
const YOU_WORDS = /\b(you|your|yours|yourself)\b/i;
/* Scene i doesn't involve the main character at all: the narration never says "you" and neither the Visual
   text nor the Characters field names them. */
function mainAbsent(i, promptText = "") {
  const sc = state.project.scenes[i];
  if (!sc) return false;
  if (YOU_WORDS.test(sc.script || "") || YOU_WORDS.test(promptText)) return false;
  const name = mainCharacterName();
  const text = `${promptText}\n${sc.visual || ""}\n${sc.characters || ""}`;
  if (name && new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)) return false;
  return !!(sc.script || sc.visual || promptText).trim();
}
const SHOT_ROTATION = ["medium", "low", "high", "ots", "action", "detail", "establishing", "pov"];
const SHOT_CUES = [
  ["ots", /\b(notic\w*|see|saw|seeing|spot\w*|look\w* (at|out|through|up)|watch\w*|star(e|ed|ing)|glanc\w*|through the window|outside)\b/],
  ["action", /\b(run|ran|running|sprint\w*|swing|swung|jump\w*|punch\w*|kick\w*|tackl\w*|fight\w*|chas\w*|throw\w*|threw|crash\w*|slam\w*|grab\w*|dodg\w*|fall\w*|fell|smash\w*|charg\w*|attack\w*|knock\w*|flying|strik\w*|struck|burst\w*|shatter\w*|break\w*|broke|lung\w*|bash\w*|ram(s|med|ming)?|shov\w*)\b/],
  ["closeup", /\b(realiz\w*|feel|felt|think|thought|panic\w*|scream\w*|shock\w*|fear|scared|terrified|regret\w*|smil\w*|laugh\w*|cr(y|ied)|sigh\w*|wonder\w*|froze|freez\w*|heart|gulp\w*)\b/],
  ["detail", /\b(phone|screen|note|keys?|sign|basket|noodles?|box|clock|wallet|receipt|label|bottle|can)\b/],
];

/* Shot for every scene up to i: the user's choice, else a cue from the narration, else the rotation —
   never the same as the scene before. */
function sceneShots(upTo) {
  const scenes = state.project.scenes, shots = [];
  for (let k = 0; k <= upTo && k < scenes.length; k++) {
    const sc = scenes[k], text = (sc.image_prompt || sc.script || "").toLowerCase();
    let shot = SHOTS[sc.shot] ? sc.shot : null;
    if (!shot) {
      shot = k === 0 ? "establishing" : (SHOT_CUES.find(([, re]) => re.test(text)) || [])[0] || SHOT_ROTATION[k % SHOT_ROTATION.length];
      // An object word ("phone") alone mustn't shrink the shot to that object when the scene is about a person
      // using it or a room full of people ("you listening to the phone", "many coworkers panicking").
      if (shot === "detail" && (/\b(you|your|he|she|they)\b[^.]{0,40}\b(listen\w*|talk\w*|call\w*|speak\w*|hold\w*|stand\w*|sit\w*|look\w*|watch\w*)\b/.test(text) ||
        /\b(people|coworkers?|crowd|everyone|others|many)\b/.test(text))) shot = "medium";
      if (k > 0 && shot === shots[k - 1]) {
        const alt = { ots: "pov", pov: "ots", action: "low", closeup: "medium" }[shot];
        shot = alt && alt !== shots[k - 1] ? alt : SHOT_ROTATION.find((s) => s !== shots[k - 1] && s !== shot);
      }
    }
    shots.push(shot);
  }
  return shots;
}
const sceneShot = (i) => sceneShots(i)[i];

/* Extra shots of one scene (shot 1 is the scene image itself): sc.shots = [{ image, prompt, shot }]. */
const MAX_SHOTS = 3;
function extraShots(sc) { return Array.isArray(sc?.shots) ? sc.shots : []; }
/* Camera for extra shot k (1 = shot 2): the user's choice, else something clearly different from shot 1. */
function extraShotType(i, k) {
  const chosen = extraShots(state.project.scenes[i])[k - 1]?.shot;
  if (SHOTS[chosen]) return chosen;
  const first = sceneShots(i)[i];
  if (k === 1) return ["closeup", "detail"].includes(first) ? "medium" : "closeup";
  return first === "ots" ? "low" : "ots";
}
function defaultShotPrompt(sc, k) {
  const what = k === 1 ? "a closer view of the person or thing this moment is about, showing their face and reaction"
    : "the same moment from another angle — the other side of the action, or over someone's shoulder";
  return `Illustrate this moment of the story:\n${(sc.script || "").trim()}\n\nThis shot: ${what}.`;
}

/* The narration of the scenes before this one (most recent kept in full), so each image continues the story. */
function storySoFar(i, limit = 1800) {
  const lines = state.project.scenes.slice(0, i).map((s, k) => `Scene ${k + 1}: ${(s.script || "").replace(/\s+/g, " ").trim()}`);
  const before = lines.map((l, k) => [k, l]).filter(([, l]) => !/: $/.test(l));
  if (!before.length) return "";
  // The opening sets time and place, so it is always kept; then as many recent scenes as fit.
  const [first, ...rest] = before;
  const kept = [];
  let size = first[1].length;
  for (let k = rest.length - 1; k >= 0; k--) {
    if (size + rest[k][1].length > limit) break;
    kept.unshift(rest[k]);
    size += rest[k][1].length;
  }
  const out = [first[1]];
  if (kept.length && kept[0][0] > first[0] + 1) out.push("(scenes in between omitted)");
  else if (!kept.length && rest.length) out.push("(scenes in between omitted)");
  return [...out, ...kept.map(([, l]) => l)].join("\n");
}

/* Opening + ending of each previous episode (oldest first), kept short. */
function previousEpisodesText(limit = 1400) {
  const clean = (t) => (t || "").replace(/\s+/g, " ").trim();
  const blocks = [...EP.chain].reverse().map((ep) => {
    const sc = ep.scenes.map((x, k) => [k, clean(x.script)]).filter(([, t]) => t);
    if (!sc.length) return "";
    const pick = sc.length <= 5 ? sc : [sc[0], ...sc.slice(-4)];
    const lines = pick.map(([k, t], n) => (n === 1 && pick[1][0] > pick[0][0] + 1 ? "(…)\n" : "") + `Scene ${k + 1}: ${t}`);
    return `Episode “${ep.name}”:\n${lines.join("\n")}`;
  }).filter(Boolean);
  while (blocks.join("\n\n").length > limit && blocks.length > 1) blocks.shift();   // drop the oldest first
  return blocks.join("\n\n").slice(-limit);
}

/* ---- time of day: the latest time clue in the narration up to this scene ---- */
const TIME_LOOKS = {
  night: "night: dark sky, street lights and lit windows on, no daylight",
  "late night": "late night: dark sky, street lights on, very few people around, no daylight",
  evening: "evening: dusk, deep blue sky turning dark, street lights coming on",
  morning: "morning: early daylight, soft morning light",
  afternoon: "afternoon: bright daylight",
  day: "daytime: daylight",
};
/* A time mentioned as a plan, worry or the past ("might spend the night outside", "don't expect me back
   tonight", "before 5pm", "you survived the night") doesn't say what time it is now. Judged on the clause the time is in. */
const NOT_NOW = /\b(might|could|would|will|won't|wouldn't|shouldn't|if|possib\w*|before|until|till|in case|plan\w*|hop\w*|prepar\w*|expect\w*|through|last|spend\w*|spent|tomorrow|yesterday|surviv\w*|endur\w*|outlast\w*|got through|earlier|previous\w*|since|ago|after (?:an?|another|one))\b/;
const saysNow = (t, index) => !NOT_NOW.test(t.slice(0, index).split(/[.,;!?]/).pop());

function timeOfDay(i) {
  let found = null;
  const items = [];
  [...EP.chain].reverse().forEach((ep) => ep.scenes.forEach((sc, k) => items.push({ sc, where: `episode “${ep.name}”, scene ${k + 1}` })));
  state.project.scenes.slice(0, i + 1).forEach((sc, k) => items.push({ sc, where: `scene ${k + 1}` }));
  items.forEach(({ sc, where }) => {
    // The Visual note often names the light ("faint evening light"), so it counts as a time clue too.
    const t = `${sc.script || ""}\n${sc.visual || ""}`.toLowerCase();
    const clock = [...t.matchAll(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)/g)].filter((m) => saysNow(t, m.index)).pop();
    let label = null, said = null;
    if (clock) {
      const h = +clock[1] % 12, pm = clock[3].startsWith("p");
      label = pm ? (h >= 5 ? "night" : "afternoon") : (h < 5 ? "late night" : "morning");
      if (pm && h >= 5 && h < 7) label = "evening";
      said = clock[0].toUpperCase().replace(/\./g, "");
    }
    // "Early evening … in the fading daylight": a real time word beats the generic "daylight"/"daytime", and
    // "fading / remaining / last daylight" is dusk, not day.
    const words = [...t.matchAll(/\b(midnight|tonight|night|nighttime|evening|dusk|sunset|dawn|sunrise|morning|noon|afternoon|daylight|daytime|the next day)\b/g)]
      .filter((m) => saysNow(t, m.index))
      .filter((m) => !(m[1] === "daylight" && /\b(fading|remaining|last|dying|dim\w*|little|enough|some)\s+$/.test(t.slice(Math.max(0, m.index - 12), m.index))));
    const specific = words.filter((m) => m[1] !== "daylight" && m[1] !== "daytime");
    const word = (specific.length ? specific : words).pop();
    if (word && (!clock || word.index > clock.index)) {
      const w = word[1];
      label = { midnight: "late night", tonight: "night", night: "night", nighttime: "night", evening: "evening", dusk: "evening",
        sunset: "evening", dawn: "morning", sunrise: "morning", morning: "morning", noon: "day", afternoon: "afternoon",
        daylight: "day", daytime: "day", "the next day": "day" }[w];
      said = w;
    }
    if (label) found = { label, said, where };
  });
  return found;
}


/* ---- "Continue from the previous image": the next scene is an EDIT of the previous scene's picture ----
   Describing the last picture in words never held (people swapped sides, bags appeared, the camera spun round).
   So ChatGPT gets the previous image and changes only what this scene's text changes. */
/* Where a scene happens, from its Visual text (else narration): "classroom", "courtyard", "hallway"… */
const PLACE_GROUPS = [
  ["classroom", /\b(class ?rooms?)\b/i],
  ["courtyard", /\b(courtyard|school grounds|(?:main|front|school(?:'s)?(?: main)?) entrance(?! to)|school gate|front gate|entrance gate)\b/i],
  ["hallway", /\b(hallways?|corridors?)\b/i],
  ["stairwell", /\b(stair ?wells?|stair ?cases?|stairs|landing)\b/i],
  ["rooftop", /\b(roof ?tops?|on the roof)\b(?![- ](?:stair|door|access|entrance|exit))/i],
  ["cafeteria", /\b(cafeteria|canteen|lunch ?room)\b/i],
  ["gym", /\b(gym(?:nasium)?)\b/i], ["library", /\b(library)\b/i],
  ["bathroom", /\b(bathroom|restroom|toilets?|washroom)\b/i],
  ["office", /\b(office|staff ?room|teachers'? room)\b/i],
  ["street", /\b(street|road|sidewalk|crosswalk)\b/i], ["parking", /\b(parking (?:lot|garage))\b/i],
  ["kitchen", /\b(kitchen)\b/i], ["bedroom", /\b(bedroom)\b/i], ["living room", /\b(living room)\b/i],
  ["basement", /\b(basement|cellar)\b/i], ["garage", /\b(garage)\b/i], ["store", /\b(store|shop|supermarket|mart)\b/i],
];
function placeOf(sc) {
  if (!sc) return "";
  for (const text of [sc.visual || "", sc.script || ""]) {
    let best = null;
    for (const [name, re] of PLACE_GROUPS) {
      const m = re.exec(text);
      if (m && (!best || m.index < best.at)) best = { name, at: m.index };
    }
    if (best) return best.name;
  }
  return "";
}
/* The images this scene continues from: the previous scene — or, when the story goes back to a place shown
   earlier (the courtyard scenes end and we are back in the classroom), the last images of THAT place. */
function editAnchors(i) {
  const prev = sceneAt(i - 1), ok = (s) => s && s.image && !state.missing.has(s.image);
  const here = placeOf(state.project.scenes[i]), before = placeOf(prev), before2 = placeOf(sceneAt(i - 2));
  // Only when the story was really somewhere else (the last two scenes), not hopping between neighbouring spots.
  if (here && before && here !== before && before2 && here !== before2) {
    const found = [];
    for (let k = i - 2; k >= 0 && found.length < 2; k--) {
      const s = state.project.scenes[k];
      if (ok(s) && placeOf(s) === here) found.push({ img: s.image, at: k });
    }
    if (found.length) return { list: found, back: true, place: here };
  }
  return { list: ok(prev) ? [{ img: prev.image, at: i - 1 }] : [], back: false, place: here };
}
function groupRefLine(c) {
  const nm = (c.name || "").trim();
  return `the "${nm}" SHEET — not one person: the shared design of EVERY unnamed ${nm.replace(/s$/i, "")} in this ` +
    "image (anyone the story doesn't name). They all wear exactly this outfit and share this face design, skin color " +
    "and body proportions; vary only their hair, glasses, hair clips and build, as the sheet shows. Never copy its " +
    "layout, labels or poses.";
}
/* "- MOB: warm ivory-white skin, …" for the given characters, from their sheets (read once, see scanPreviousBags). */
function lookLines(chars) {
  return chars.filter((c) => !isGroupChar(c)).map((c) => {
    const look = ig.looks[(c.images || []).find((f) => !state.missing.has(f)) || ""] || "";
    const extra = (c.description || "").trim();
    return look || extra ? `- ${(c.name || "").trim()}: ${[look, extra].filter(Boolean).join(" ")}` : "";
  }).filter(Boolean).join("\n");
}
/* How each feeling is drawn on these simple faces — the same in every prompt mode. */
function expressionRules() {
  return "EXPRESSIONS: the face design stays the sheet's: the SAME small solid-black oval eyes in every expression — " +
    "never bigger, never round white eyeballs with a dot pupil, never wide-open staring circles; no nose. The " +
    "EXPRESSION is exactly the feeling THIS SCENE names — not a stronger one — drawn only with short eyebrow lines and " +
    "a small mouth, subtle like the sheet's expression row. Know the difference:\n" +
    "- serious / thinking / focused / determined: eyebrows almost STRAIGHT, only a slight tilt toward the nose, eyes " +
    "calm and steady, mouth a short flat line. Calm and in control — NOT angry, no frown, no V-shaped brows.\n" +
    "- angry / mad / furious: eyebrows sharply tilted into a V, mouth turned down or teeth gritted.\n" +
    "- worried / nervous / uneasy: eyebrows tilted UP toward the middle, mouth a small wavy or flat line, maybe a sweat drop.\n" +
    "- shocked / alarmed / realizing something is wrong: ALERT, not blank — eyebrows lifted a little and pulled " +
    "slightly together (tense), eyes still the small black ovals looking sharply at the danger, mouth a small tight " +
    "line or a tiny open oval, maybe a sweat drop or a small shock mark beside the head. The face of someone who " +
    "understands instantly and is already thinking — never a gaping, empty or stupid look.\n" +
    "- scared / terrified: eyebrows tilted up in the middle, small open mouth, sweat drop — still small eyes.\n" +
    "- surprised (harmless): eyebrows raised, small oval mouth.\n" +
    "- relieved / calm / relaxed: eyebrows relaxed and level, small soft mouth or slight smile.\n" +
    "- happy / joking: relaxed eyebrows, a small smile or smirk.\n" +
    "The main character always looks capable and sharp — never dumb, dazed, blank, sleepy or cutesy, whatever they " +
    "feel. No blush on the cheeks, no shiny highlights or sparkles in the eyes, no big glossy eyes — none of that is on " +
    "the sheets.";
}
/* "EVERY UNNAMED STUDENT: …" — the shared design from each group sheet in this scene. */
function groupRules(chars) {
  return chars.filter(isGroupChar).map((c) => {
    const nm = (c.name || "").trim(), look = ig.looks[(c.images || []).find((f) => !state.missing.has(f)) || ""] || "";
    return `EVERY UNNAMED ${nm.toUpperCase()} (important — the "${nm}" sheet): everyone in this image who belongs to ` +
      `this group and isn't a named character — classmates, people in the background, crowds running past — ` +
      "follows the sheet exactly: the same outfit (no other clothes, no casual wear, no different colors), the same " +
      "skin color and face design. Only their hair and small accessories vary." +
      (look ? `\nThe sheet, in words: ${look}` : "") + ((c.description || "").trim() ? `\n${c.description.trim()}` : "");
  }).join("\n\n");
}
function continuesPrevious(i, shotIdx = 0) {
  if (shotIdx > 0 || i < 1) return false;
  if (IG().continuity === false || IG().edit_prev === false) return false;
  const prev = sceneAt(i - 1);
  return !!(prev && prev.image && !state.missing.has(prev.image));
}
/* Who holds which weapon or tool, by name, read from the story so far ("MOB ... holding the metal mop handle",
   "You pick up your metal weapon", "hands the pipe to FRIEND_LEO"). "Keep held items in the same hand" isn't enough:
   ChatGPT can't tell from an old picture which person was holding it, and hands it to whoever has the clearest face. */
const HELD_THING = "(?:guns?|handguns?|pistols?|rifles?|shotguns?|revolvers?|bats?|crowbars?|shovels?|axes?|hatchets?|machetes?|" +
  "knife|knives|swords?|spears?|pipes?|hammers?|wrench(?:es)?|batons?|clubs?|sticks?|poles?|rods?|bars?|planks?|boards?|" +
  "broom(?: handle)?s?|mop(?: handle)?s?|handles?|weapons?|flashlights?|torch(?:es)?|lanterns?|shields?|extinguishers?)";
const HOLD_VERB = /\b(hold\w*|grip\w*|clutch\w*|carr(?:y|ies|ying|ied)|wield\w*|grab\w*|pick\w* up|retriev\w*|brandish\w*|rais\w*|swing\w*|in (?:his|her|their|your) hands?)\b/i;
const GIVE_RE = new RegExp(`\\b(?:gives?|hands?|passe?s?|tosse?s?|throws?)\\b[^.]*?\\b${HELD_THING}\\b[^.]*?\\bto\\s+([A-Z][A-Z0-9_]+|you)\\b`);
function heldItems(i) {
  const chars = usableCharacters().filter((c) => (c.name || "").trim());
  const main = chars.find((c) => c.main);
  const holders = new Map();   // id -> { c, thing }
  const generic = /^(?:(?:metal|his|her|their|your|the|a|an)\s+)*(?:weapons?|handles?)$/i;
  const thingRe = new RegExp(`((?:\\b(?!the\\b|a\\b|an\\b|his\\b|her\\b|their\\b|your\\b|while\\b|and\\b)[a-z]+\\s+){0,2}${HELD_THING})\\b`, "i");
  for (let k = 0; k <= i; k++) {
    const sc = state.project.scenes[k]; if (!sc) continue;
    const prompt = (sc.image_prompt || "").replace(/^[\s\S]*?What to show:\s*/i, "");
    for (const s of `${sc.script || ""} ${sc.visual || ""} ${prompt}`.split(/(?<=[.!?])\s+|\n+/)) {
      if (NOT_SHOWN.test(s)) continue;
      const give = s.match(GIVE_RE);
      const thingM = s.match(thingRe);
      if (!thingM) continue;
      let who = null;
      if (give) {
        who = /^you$/i.test(give[1]) ? main : chars.find((c) => c.name.trim().toUpperCase() === give[1].toUpperCase());
      } else {
        const v = s.match(HOLD_VERB);
        if (!v && !/\bwith (?:the|a|his|her|their|your) [^.]*\bin (?:his|her|their|your) hand/i.test(s)) continue;
        const before = s.slice(0, v ? v.index : s.length);
        // The person doing the holding: the LAST name before the verb ("MOB faces him while holding" → MOB).
        let best = -1;
        for (const c of chars) {
          const m = [...before.matchAll(new RegExp(`\\b${c.name.trim().replace(/[^A-Za-z0-9_]/g, "")}\\b`, "g"))].pop();
          if (m && m.index > best) { best = m.index; who = c; }
        }
        if (!who && /\b(you|your)\b/i.test(before + (thingM[0] || ""))) who = main;
        if (!who && /\byour\b/i.test(s)) who = main;
      }
      if (!who) continue;
      const thing = thingM[1].trim().toLowerCase();
      if (/\b(door|cabinet|locker|window|gate|drawer|car|cart|suitcase)\b/.test(thing)) continue;   // a door handle isn't carried
      // Passed on: the giver no longer has it.
      if (give) for (const [id, h] of holders) if (h.thing.split(" ").pop() === thing.split(" ").pop()) holders.delete(id);
      const had = holders.get(who.id);
      // "metal weapon" after "metal mop handle" is the same thing — keep the clearer name.
      if (had && generic.test(thing)) continue;
      holders.set(who.id, { c: who, thing });
    }
  }
  return [...holders.values()];
}
function heldItemsRule(i, present) {
  const here = new Set(present.map((c) => c.id));
  const held = heldItems(i).filter((h) => here.has(h.c.id));
  if (!held.length) return "";
  const names = held.map((h) => h.c.name.trim());
  const others = present.filter((c) => (c.name || "").trim() && !isGroupChar(c) && !isUndeadChar(c) &&
    !held.some((h) => h.c.id === c.id)).map((c) => c.name.trim());
  return "WHO HOLDS WHAT (important — check before finishing): " +
    held.map((h) => `${h.c.name.trim()} is holding the ${h.thing} — in ${h.c.name.trim()}'s own hand, the person drawn ` +
      `from ${h.c.name.trim()}'s character sheet`).join("; ") + ". " +
    (others.length ? `${others.join(", ")} ${others.length === 1 ? "does" : "do"} NOT hold ${held.length === 1 ? "it" : "any of these"} ` +
      "and have no weapon — their hands are empty or doing what the scene says. " : "") +
    `If an earlier picture seems to show ${held.length === 1 ? "it" : "an item"} in someone else's hand, that picture is wrong: ` +
    `give it back to ${names.join(" / ")}. This only changes if THIS SCENE says it was dropped, put down or handed over.`;
}

function editImagePrompt(i, scenePrompt, plan, retry) {
  const total = state.project.scenes.length, parts = [];
  const anchors = editAnchors(i);
  parts.push(anchors.back
    ? `Make scene ${i + 1} of ${total} of an animated story. The story goes back to the ${anchors.place}, shown last in ` +
      `${anchors.list.map((a) => sceneLabel(a.at)).join(" and ")} (Image${anchors.list.length > 1 ? "s 1–2" : " 1"}): ` +
      "the same place and layout, but its light and time of day are old (see LIGHT AND TIME OF DAY). What the people " +
      "do comes from THIS SCENE and STORY SO FAR."
    : `Make scene ${i + 1} of ${total} of an animated story. It continues directly from Image 1, the previous ` +
      `scene (${sceneLabel(i - 1)}): same place, same people in the same spots — only what THIS SCENE says changes, and ` +
      "the camera, which is set in CAMERA SHOT below.");
  if (plan.lines.length) parts.push(`REFERENCE IMAGES (attached, in this order):\n${plan.lines.map((l) => `- ${l}`).join("\n")}`);
  if (ART.rules.length) parts.push(`EXTRA RULES (always follow):\n${ART.rules.map((r) => `- ${r}`).join("\n")}`);
  const story = storySoFar(i);
  if (story) parts.push(`STORY SO FAR (for context only):\n${story}`);
  parts.push(`THIS SCENE (the moment to show now):\n${scenePrompt.trim()}`);
  const seating = seatingRule(i, scenePrompt);
  if (seating) parts.push(seating);
  const prevImg = (anchors.list[0] || {}).img || sceneAt(i - 1).image, layout = ig.layoutScans[prevImg] || "";
  const camAsked = CAMERA_WORDS.test(scenePrompt) || !!SHOTS[state.project.scenes[i].shot];
  parts.push("SAME PLACE, SAME POSITIONS (most important): if THIS SCENE still happens in the same place as Image 1 — it " +
    "usually does, the story just continues — the place stays exactly as in Image 1, and everyone starts from where " +
    "they are in Image 1: inside stays inside, outside stays outside, whoever is in a gateway or doorway stays in it, " +
    "on the same side of every gate, door, wall and window. Same clothes, hair and things they carry — bags too: " +
    "whoever has a bag keeps it, whoever has none gets none, unless THIS SCENE says so. Gates and doors stay open or " +
    "closed as they are; buildings, furniture, lighting and time of day stay the same." +
    (layout ? `\nWhere everything is in Image 1 (measured from it):\n${layout}` : ""));
  parts.push("WHAT CHANGES (important — this is a NEW moment, not a copy of Image 1): (1) Where THIS SCENE puts someone or " +
    "says what they do or look at (for example \"stands several steps away, looking toward him\", \"approaches\", " +
    "\"backs away\"), THIS SCENE wins: move them there and pose them that way — walking a few steps within the same " +
    "area is fine, but never through a closed gate, door or wall. (2) Everyone else is alive in this moment too: they " +
    "look at and react to what is happening NOW (the event THIS SCENE is about), with a new pose and an expression " +
    "that fits — turning their heads and bodies toward it, flinching, stepping back, holding each other, pointing. " +
    "Nobody keeps the exact same pose, face and gaze as in Image 1 unless they are frozen still on purpose. They stay " +
    "in the same part of the place unless THIS SCENE moves them.");
  const barrier = barrierRule(i, scenePrompt);
  if (barrier) parts.push(barrier);
  const pushing = pushRule(i, scenePrompt);
  if (pushing) parts.push(pushing);
  const crowdText = `${scenePrompt}\n${state.project.scenes[i].script || ""}`;
  const crowdUndead = UNDEAD_WORDS.test(crowdText) || presentCharacters(i, scenePrompt).all.some(isUndeadChar);
  if (crowdUndead || CROWD_WORDS.test(crowdText)) parts.push(crowdRule(crowdUndead) + " They stay in the same " +
    "area as in Image 1, but if Image 1 shows them in a row, a grid or all facing one way, do not copy that — redraw them as above.");
  // The camera picked in the image window (Low angle, Wide establishing…) is the camera; else the Visual text's.
  const picked = SHOTS[state.project.scenes[i].shot] ? SHOTS[state.project.scenes[i].shot][1] : "";
  const moveCam = "Draw a NEW picture from this camera — its framing must look clearly different from Image 1. Image 1 " +
    "is the map of the place and of where everyone is, not a picture to copy. Moving the camera does NOT move anyone: " +
    "it is the same place and the same people in the same spots, seen from the new camera position. If the camera now " +
    "looks the other way, left and right swap in the picture and what was behind the old camera becomes the " +
    "background — but nobody changes place or side.";
  // No camera chosen and none in the text: the automatic shot for this scene (cue words, else the rotation —
  // never the same as the scene before), as before this mode existed. Keeping Image 1's camera froze every scene.
  const auto = sceneShots(i)[i];
  parts.push(picked
    ? `CAMERA SHOT (required — the user chose it): ${picked} ${moveCam}`
    : camAsked
      ? `CAMERA SHOT (required): the camera THIS SCENE's text asks for (its angle, height, distance and direction). ${moveCam}`
      : `CAMERA SHOT (required): ${SHOTS[auto][1]} ${moveCam}`);
  parts.push("Only if THIS SCENE clearly happens somewhere else (another room, another place, or a view from somewhere " +
    "else such as looking out of a window at the street) draw a new picture of that place. Even then, how each person " +
    "looks comes from their CHARACTER SHEET and LOOKS below — never from the people in Image 1.");
  const present = presentCharacters(i, scenePrompt);
  const holding = heldItemsRule(i, present.all);
  if (holding) parts.push(holding);
  const undeadChars = present.all.filter(isUndeadChar);
  if (undeadChars.length) parts.push(`${undeadChars.map((c) => (c.name || "").trim()).join(", ")} keep${undeadChars.length === 1 ? "s" : ""} ` +
    "the infected look from their character sheet (skin, pale eyes with dark rings, veins, open mouth and drool), as in Image 1.");
  if (mainAbsent(i, scenePrompt)) {
    const who = mainCharacterName();
    parts.push(`${who || "The main character"} (the story's "you") is not part of this moment: if Image 1 shows them, ` +
      "this scene is somewhere else or about other people — do not draw them.");
  }
  const tod = timeOfDay(i);
  // Going back to a place shown earlier: that old image has the OLD light (afternoon sun when it's now dusk).
  // The light comes from the scene just before, never from the old image.
  const oldAt = anchors.back && anchors.list.length ? anchors.list[0].at : -1;
  if (oldAt >= 0) {
    const then = timeOfDay(oldAt), last = sceneAt(i - 1);
    parts.push(`LIGHT AND TIME OF DAY (most important — overrides "drawn the same way"): Image 1 is an OLD picture from ` +
      `${sceneLabel(oldAt)}${then ? `, drawn in the ${then.label}` : ""}. Time has passed since then. Copy only its ` +
      `place and layout — NEVER its sky, sunlight, shadows or colors. It is now ${tod ? TIME_LOOKS[tod.label] : "the time of the scene just before"}` +
      `, exactly as dark and with the same sky, light and colors as the scene just before (${sceneLabel(i - 1)}` +
      `${last && last.visual ? `: “${sentencesOf(last.visual)[0]}”` : ""}). Redraw the sky, the light on every wall and ` +
      "floor, the shadows and the light on the people to match that — never brighter or more daylit than it.");
  } else if (tod) parts.push(`TIME OF DAY: ${tod.label}. Unless THIS SCENE says time has passed, it is still ${tod.label}, as in Image 1.`);
  if (S().story?.ruined === false) parts.push("The outbreak has only just started: places look normal and clean; the only " +
    "damage is what the story describes.");
  if (retry > 0) parts.push(`NEW ATTEMPT: this scene was already drawn ${retry} time${retry === 1 ? "" : "s"} and rejected. ` +
    "Re-read THIS SCENE and show every point of it, while still keeping everyone where they are in Image 1.");
  const looks = lookLines(presentCharacters(i, scenePrompt).all.filter((c) => (c.name || "").trim()));
  parts.push("ANATOMY (check before finishing): every person has exactly TWO arms with a hand each, and two legs — never a " +
    "missing, extra or melted-together arm. Count them for each person. In a fight, grab, hug or struggle — where " +
    "bodies overlap — decide first what EACH of the two hands of EACH person is doing and draw both clearly: for " +
    "example the attacker's two hands gripping both of the other person's shoulders, and the other person's one hand " +
    "holding the gun while the other hand pushes against the attacker's chest. A hand THIS SCENE doesn't mention still " +
    "does something visible (pushing, bracing, reaching). Every arm connects to a shoulder of its own body; an arm " +
    "may only be hidden if the body in front clearly covers it.");
  parts.push("LOOKS (important): every named person's face, eyes, hair, skin and clothes come from their CHARACTER " +
    "SHEET, never from Image 1 — Image 1 is only for the place, the positions and the camera. Keep each sheet's exact " +
    "eye shape and size and simple face (for example small dot eyes stay small dot eyes). Unnamed extras use the same " +
    "simple design as the sheets." + (looks ? "\nEXACTLY HOW EACH ONE LOOKS (read from their sheet — follow it literally, " +
    "SKIN COLOR first: each person keeps their OWN skin color, never one shared color for everyone, matched to the measured color code; if Image 1 or an earlier scene drew someone's skin more peach, orange, tan or darker than their sheet, that was a mistake — correct it):\n" + looks : ""));
  const groups = groupRules(presentCharacters(i, scenePrompt).all);
  if (groups) parts.push(groups);
  parts.push(expressionRules());
  parts.push("STYLE AND COLORS: the drawing style and colors of the CHARACTER SHEETS — clean outlines, flat matte " +
    "colors, the same muted palette. No brighter, more saturated or pinker colors than the sheets, no shine, glow or " +
    "extra detail. If Image 1 looks brighter, more colorful or more detailed than the sheets, that is drift from earlier " +
    "images: tone it back to the sheets' look instead of copying it.");
  parts.push("COMPOSITION: exactly 16:9 widescreen (1672x941).");
  if (IG().no_text) parts.push("NEVER DRAW: any text, letters, captions, speech bubbles, logos or watermarks.");
  return parts.join("\n\n");
}

/* Groups of infected / extras: left alone the model draws an evenly spaced grid of identical figures all facing
   the same way (copied from the group sheet's lineup). Used by both the full and the continue-from-image prompt. */
const UNDEAD_WORDS = /\b(zombies?|infected|undead|creatures?|monsters?|ghouls?|walkers?|biters?|mutants?|horde)\b/i;
const CROWD_WORDS = /\b(crowd|group|people|students|classmates|coworkers|several|many|horde|others|teachers|bystanders|figures|everyone|men|women)\b/i;
function crowdRule(undead) {
  return "NO LINEUPS, NO GRID (important — a group must look like a real, messy moment): when two or more " +
    (undead ? "infected, zombies or " : "") + "other people appear — " +
    "PLACEMENT: never spread them evenly like chess pieces or a parade. Bunch them unevenly: a few tight clumps of 2–6 " +
    "pressed together (around a doorway, the gate, a fallen body, a bench), a few loners, and wide EMPTY patches of " +
    "ground with nobody. Some overlap or are half-hidden behind walls, trees, cars, pillars or each other. At street " +
    "level, one is close to the camera (big), others in the middle distance and far away (small); when the camera " +
    "looks down from a height, they are all far away and small, but still clumped unevenly. " +
    "DIRECTION: every one faces a DIFFERENT way — some with their backs to the camera, some side-on walking left, some " +
    "walking right, some away into the distance, only a few toward the camera. Never most of them facing the same way. " +
    "POSES: every one does something different" + (undead
      ? " — one standing slack and motionless with head tilted, one limping or dragging a leg, one crouched or kneeling " +
        "over something on the ground, one slumped against a wall, one lying on the ground, one bumping into another, one " +
        "with arms hanging, one with head thrown back. Only a few are hunched; nobody copies the same pose as the one beside them."
      : " — standing, talking, turning, walking off, pointing, leaning on something; nobody copies the pose of the one beside them.") +
    " The character or group sheet shows them standing in a neat row with one pose: that is ONLY their look — never " +
    "copy its row, spacing, pose or direction, nor an earlier image's.";
}

function fullImagePrompt(i, scenePrompt, retry = 0, shotIdx = 0) {
  if (continuesPrevious(i, shotIdx)) return editImagePrompt(i, scenePrompt, referencePlan(i, scenePrompt, shotIdx), retry);
  const present = presentCharacters(i, scenePrompt), chars = present.all, main = chars.find((c) => c.main);
  const plan = referencePlan(i, scenePrompt, shotIdx);
  const total = state.project.scenes.length;
  const shots = sceneShots(i);
  // An extra shot is compared with this scene's shot 1, not with the previous scene.
  const shot = shotIdx > 0 ? extraShotType(i, shotIdx) : shots[i], prevShot = shotIdx > 0 ? shots[i] : shots[i - 1];
  // The scene's own Visual text already places the camera ("Camera positioned beside MOB…"): an automatic shot
  // type on top of it (e.g. a random "low angle, looking up") fights it. Only a shot the user picked still applies.
  const sceneCam = shotIdx === 0 && !SHOTS[state.project.scenes[i].shot] && CAMERA_WORDS.test(scenePrompt || "");
  const parts = [shotIdx > 0
    ? `Create one illustration: shot ${shotIdx + 1} of scene ${i + 1} of ${total} of an animated story. It shows the SAME ` +
      "MOMENT as the scene's shot 1 (attached), from a different camera — like the next cut in a film of the same action."
    : `Create one illustration: scene ${i + 1} of ${total} of an animated story. The scenes form one continuous story, ` +
      "and each scene is a NEW SHOT — like the next panel of a comic or the next cut in a film — so viewers always see something new."];
  // An episode's world text sets the mood (e.g. a horror episode): it lifts the default plain-lighting / simple-background
  // parts of the style, while line work and character design stay locked.
  const world = (S().story?.world || "").trim();
  if (ART.style) parts.push(`ART STYLE: ${ART.style}` + (world ? "\nMOOD EXCEPTION: lighting, darkness, background detail " +
    "and atmosphere come from THE WORLD RIGHT NOW below. It replaces the 'plain, even lighting', 'muted natural palette', " +
    "'one soft shadow tone' and 'simple backgrounds' parts of this style — backgrounds should be as rich and atmospheric " +
    "as it describes. Only if it describes darkness, night or a creepy mood: strong contrast, deep near-black shadows " +
    "filling corners and edges, light only where a light source is. The same light falls on the CHARACTERS: in a dark " +
    "scene every person and creature is dimmed and darkened like the room around them — darker, duller colors, faces and " +
    "bodies partly in shadow, bright colors (such as orange fungus) muted, never glowing — and never lit more brightly or " +
    "more colorfully than their surroundings, as if pasted in from a well-lit image. Keep the light level on them the " +
    "same as in the previous scene when we're still in the same place. If it describes daylight, keep daylight. Still drawn " +
    "with the same flat outlines and flat color shapes." : ""));
  if (ART.rules.length) parts.push(`EXTRA RULES (always follow):\n${ART.rules.map((r) => `- ${r}`).join("\n")}`);
  if (plan.lines.length) parts.push(`REFERENCE IMAGES (attached, in this order):\n${plan.lines.map((l) => `- ${l}`).join("\n")}`);
  if (chars.length) {
    const looks = lookLines(chars.filter((c) => (c.name || "").trim()));
    const groups = groupRules(chars);
    parts.push(`CHARACTERS WHO CAN APPEAR (draw them as in their reference images):\n${chars.map((c) => `- ${(c.name || "Main character").trim()}${c.description ? `: ${c.description.trim()}` : ""}`).join("\n")}` +
      (looks ? "\nEXACTLY HOW EACH ONE LOOKS (read from their sheet — follow it literally, SKIN COLOR first: each person " +
        "keeps their OWN skin color, never one shared color for everyone, matched to the measured color code; if Image 1 or an earlier scene drew someone's skin more peach, orange, tan or darker than their sheet, that was a mistake — correct it):\n" + looks : "") +
      (main ? `\nThe story is told in the second person: "you" is ${(main.name || "the main character").trim()}.` : ""));
    if (groups) parts.push(groups);
    parts.push(expressionRules());
  }
  // Only send the rules that apply to this scene: a long prompt full of zombie / weapon / injury rules for a quiet
  // classroom moment buries the instructions that matter.
  const sceneObj = state.project.scenes[i] || {};
  const hereText = `${scenePrompt}\n${sceneObj.script || ""}\n${sceneObj.visual || ""}`;
  const recentText = [hereText, ...[1, 2, 3].map((k) => sceneAt(i - k)).filter(Boolean)
    .map((s) => `${s.script || ""}\n${s.visual || ""}`), S().story?.world || ""].join("\n").toLowerCase();
  const has = (re, text = recentText) => re.test(text);
  const undeadChars = present.all.filter(isUndeadChar);
  const undead = undeadChars.length > 0 || has(/\b(zombies?|infected|undead|creatures?|monsters?|ghouls?|walkers?|biters?|mutants?|corpses? (?:rise|rising|moving|walking))\b/);
  const injured = has(/\b(injur\w*|wound\w*|bleed\w*|blood\w*|hurt|bitten|bite|sling|limp\w*|broken (?:arm|leg|hand))\b/);
  const farView = has(/\b(street|road|outside|below|window|courtyard|gate|distance|far|roof\w*|balcon\w*|from above|high[- ]angle|across|parking|yard|field)\b/, hereText.toLowerCase());
  const several = undead || has(/\b(crowd|group|people|students|classmates|coworkers|several|many|horde|others|teachers|bystanders|figures|everyone|men|women)\b/, hereText.toLowerCase());
  const watching = has(/\b(window|watch\w*|outside|below|across|distance|look\w* (?:out|down|through))\b/);
  parts.push("SAME DESIGN FOR EVERYONE: every person in the image — including extras, crowds, victims and people in the " +
    "background — is drawn with exactly the same simple character design as the style examples and character references " +
    "(characters with their own reference keep THEIR face and hair from it — the generic 'small dot eyes' face is only for " +
    "everyone else). " +
    "Never give anyone a different, more realistic or more detailed design (no normal skin-colored realistic faces)" +
    (undead ? " unless the EXTRA RULES say otherwise for them (for example zombies)" : "") + ". People who already appeared in earlier scenes keep exactly " +
    "the same hairstyle, clothes, accessories and colors as before (see the previous scene images and STORY SO FAR) — except " +
    "that a character's own reference image always overrides how earlier images drew them.");
  parts.push("ANATOMY: every person has exactly two arms, two hands and two legs — never an extra arm, hand or leg. Count them. " +
    "Every hand must clearly belong to one of that person's two arms." + (injured ? " If someone holds an injured arm, their other hand " +
    "holds it, so they have no free hand left for anything else (don't also show them pushing a door or touching the counter)." : ""));
  const previously = IG().continuity !== false ? previousEpisodesText() : "";
  if (previously) parts.push(`PREVIOUS EPISODES (this episode continues the story; for context only):
${previously}`);
  const story = IG().continuity !== false ? storySoFar(i) : "";
  if (story) parts.push(`STORY SO FAR (already shown in earlier images, for context only):\n${story}`);
  const tod = timeOfDay(i);
  if (shotIdx === 0) {
    if (tod) parts.push(`TIME OF DAY: ${tod.label} (${tod.said}, from ${tod.where}). Unless the narration says time has passed, ` +
      `it is still ${tod.label}. Anything outdoors or seen through windows must look like ${TIME_LOOKS[tod.label]}` +
      (world ? " (THE WORLD RIGHT NOW decides which lights work and how dark it is)." : "."));
    if (world) parts.push(`THE WORLD RIGHT NOW (true for every place in this episode; it sets the mood of every image):\n${world}\nShow this in every background — ` +
      "outdoors, through windows and open doors, and inside where it fits — always seen from where the characters are " +
      "(from an upstairs window, looking down on it). It wins over the style examples and the previous " +
      "scene images: if they show a cleaner or more normal world, keep their layout but change their condition to match this.");
    // Props alone (a few wrecked cars) leave the rest looking fresh: when the world is in ruin, age EVERY surface.
    // Checked against the world text AND the story itself, since the world field is often left empty.
    const storyText = [world, previousEpisodesText(), ...state.project.scenes.map((s) => s.script || "")].join(" ");
    // The "World already in ruin" tickbox: off for a story set as the outbreak begins.
    const ruined = S().story?.ruined !== false;
    if (!ruined) parts.push("EARLY OUTBREAK (important): the outbreak has only just started, so the world is NOT a ruin yet. " +
      "Places look normal, lived-in and maintained: trimmed lawns, intact clean windows, painted walls, tidy streets and " +
      "sidewalks, cars parked normally, shops stocked and in order, homes furnished and clean. The ONLY damage, mess or " +
      "abandonment is what the story itself describes in this or earlier scenes (a smashed window, a crashed car, a " +
      "barricaded door) — nothing else is overgrown, cracked, littered, stained, peeling, looted or broken. If the style " +
      "examples, character references or earlier images show a decayed world, do NOT copy that decay: draw the place clean.");
    else if (/zombie|infected|outbreak|apocalyp|post-?apoc|wasteland|plague|pandemic|end of the world|overrun|horde/i.test(storyText))
      parts.push("WORLD IN DECAY (important): the whole environment looks neglected and falling apart, not just a few props. " +
        "Grass is overgrown, patchy and dried yellow-brown; weeds and vines push through cracked pavement, walls and steps. " +
        "Walls are grimy and stained with peeling, faded paint and dirt streaks; windows are cracked, smashed, dusty or boarded. " +
        "Roads and sidewalks are cracked and covered in litter, leaves, papers, debris and abandoned belongings. Doors hang open, " +
        "fences are broken, signs are tilted or fallen, shop fronts are looted. Indoors: dust, overturned furniture, scattered " +
        "items, stains. Colors are dull, dusty and desaturated (grey-brown, faded greens) — nothing looks fresh, clean, new, " +
        "freshly painted or well kept. Keep the flat cartoon style; show the decay with simple flat shapes and outlines.");
  } else {
    // An extra shot is the same second as shot 1: its PICTURE is the truth for the whole world in it. Scene-level
    // world rules (early outbreak "draw the place clean", time-of-day words, decay) are left out — they kept
    // fighting shot 1 (smoke removed, daylight added).
    parts.push("SHOT 1 IS THE MASTER (most important rule — it wins over every other rule in this prompt except the " +
      "character sheets for faces): this is the same second as shot 1 (attached), seen from another camera. Everything " +
      "in shot 1 that this camera can see is here, unchanged: the sky, weather, clouds, light, darkness, shadows and " +
      "colors; every SMOKE column, fire, glow, explosion, damage, debris, blood, broken glass and barricade; every " +
      "building, skyline, tree, wall, railing, prop and object; lit or dark windows and lamps. Even if this prompt's " +
      "text never mentions them, keep them, at the same spots in the world (smoke rising from the same part of the city " +
      "skyline). Never add anything shot 1 does not have, never remove or clean up anything it has, never make it " +
      "brighter, darker, calmer or cleaner. A closer camera simply shows less of the same world.");
  }
  parts.push(`THIS SCENE (draw this moment):\n${scenePrompt.trim()}`);
  const seating = seatingRule(i, scenePrompt);
  if (seating) parts.push(seating);
  if (undeadChars.length) parts.push(`LOOK FROM THE CHARACTER SHEET (important): ${undeadChars.map((c) => (c.name || "").trim()).join(", ")} ` +
    `${undeadChars.length === 1 ? "is" : "are"} drawn exactly as on ${undeadChars.length === 1 ? "their" : "their own"} CHARACTER ` +
    "reference sheet, which shows an infected look — copy it fully: the same skin color, the same blank or pale eyes " +
    "with the dark rings around them, the same veins or marks on the skin, the same open mouth, teeth and drool, the " +
    "same messy hair, clothes and hunched posture. Do this even when the narration only calls them a stranger, a man " +
    "or an attacker: never redraw them with a normal, healthy human face. The other people only react the way the story says.");
  const absent = shotIdx === 0 && mainAbsent(i, scenePrompt);
  if (absent) {
    const who = mainCharacterName();
    parts.push(`MAIN CHARACTER NOT IN THIS SHOT (important): this scene is about other people — ${who ? `${who}, ` : ""}the ` +
      "main character (the story's \"you\"), is NOT in it. Do not draw them anywhere in the image: not in the " +
      "foreground, not at a window, not as a shoulder or the back of a head, not in the background. The previous scene " +
      "images show them only because those scenes were about them — here, draw only the people THIS SCENE names, where it " +
      "puts them. The camera is simply there with these people.");
  }
  const barrier = barrierRule(i, scenePrompt);
  if (barrier) parts.push(barrier);
  const pushing = pushRule(i, scenePrompt);
  if (pushing) parts.push(pushing);
  if (shotIdx > 0) parts.push("SAME MOMENT, NEW CAMERA (most important): this image must cut seamlessly with SHOT 1. " +
    "Nothing in the story has moved on: the same place, the same people in the same spots and poses, facing the same " +
    "ways, with the same expressions, clothes, hair, bags and held items, the same lighting and time of day. Keep the " +
    "film rule of sides: someone on the left of another person in shot 1 stays on their left here (unless the camera " +
    "is clearly behind them). Only the camera position, angle and distance change, so different parts of the same " +
    "scene fill the frame. Do not add, remove or swap people or objects.");
  // "Generate again" with the same prompt otherwise lands on the same picture every time.
  if (retry > 0) parts.push(`NEW ATTEMPT (important): this scene has already been drawn ${retry} time${retry === 1 ? "" : "s"} ` +
    "and the result was rejected because it did not show what THIS SCENE asks for. Re-read THIS SCENE and draw every point " +
    "of it literally — every person it names is clearly visible (the main character with their face, not just a hand), and " +
    "everything it asks for is there. Use a clearly different composition and camera position from an obvious first try.");
  // Narration stops naming people who are standing right there; keep them in the shot.
  const carried = present.carried.filter((c) => !c.main);
  if (carried.length) parts.push(`STILL HERE: ${carried.map((c) => (c.name || "").trim()).join(", ")} ` +
    `${carried.length === 1 ? "was" : "were"} with the main character in the last scenes and ${carried.length === 1 ? "is" : "are"} ` +
    "still right there, even though this scene's narration doesn't name them — draw them in the same place relative to the " +
    "main character as in the previous scene images (for example still just behind them), holding the same things. Leave " +
    "someone out only if the story says they left, or if the camera clearly can't see that spot.");
  const door = doorState(i);
  if (door) parts.push(`DOOR (continuity): ${door.at === i ? "this scene" : sceneLabel(door.at)} says “${door.sentence}”. ` +
    `So that door is now ${door.state}${door.who ? `, and it was ${door.who} who did it` : ""}. ` +
    "It is the SAME door as in the previous scene images: same place in the wall, hinges on the same side, and the handle " +
    "stays on the same edge — the edge that swings, opposite the hinges (never move it to the hinge side). " +
    (/^OPEN/.test(door.state)
      ? `${door.who ? `${door.who} is still at the doorway where they opened it` : "Whoever opened it is still at the doorway"} ` +
        "unless the narration says they moved. Anyone on the other side did NOT open it and is not holding it (unless the " +
        "narration says so): they are seen THROUGH the open doorway, in the room beyond as it looked last time we saw it."
      : "Keep it shut in this image unless this scene's narration opens it."));
  if (sceneCam) parts.push("CAMERA SHOT: exactly where and how THIS SCENE's “What to show” places the camera — follow it " +
    "literally. Poses change only as far as the action asks (a head turn, " +
    "a reaction); someone seated stays in the same seat facing the same way.");
  else parts.push(`CAMERA SHOT: ${absent && shot === "ots" ? "OVER-THE-SHOULDER SHOT: from behind the shoulder of one of " +
    "the people in this scene (partly visible in the foreground), looking at what they see; that subject is sharp and in focus." :
    absent && shot === "pov" ? "POINT-OF-VIEW SHOT: what one of the people in this scene sees, filling the frame." : SHOTS[shot][1]}` + (shotIdx > 0
    ? ` Shot 1 of this scene is a ${SHOTS[prevShot][0].toLowerCase()} shot; this one must use a clearly different camera ` +
      "angle and distance — but the people keep the same poses, since it is the same moment."
    : prevShot ? ` The previous scene was a ${SHOTS[prevShot][0].toLowerCase()} shot; ` +
      "this one must look clearly different — new camera angle, distance and framing. Poses change only as far as the " +
      "action asks (a head turn, a reaction); someone seated stays in the same seat facing the same way." : ""));
  // Image models can't do reverse angles in a room they were shown: asked for a face that the last image showed
  // from behind, they keep the old background and spin the person (and their desk) round instead. So the camera
  // never crosses to the other side of the room while we stay there (the film "180-degree rule").
  const anchorImg = shotIdx > 0 ? state.project.scenes[i].image : sceneAt(i - 1)?.image;
  const layout = (anchorImg && ig.layoutScans[anchorImg]) || "";
  const anchorName = shotIdx > 0 ? "shot 1 of this scene" : "the previous scene image";
  const rev = reverseShot(i, scenePrompt, shotIdx);
  if (rev) {
    parts.push("FRONT VIEW (this is what THIS SCENE asks for — do it): show the main character from the FRONT, facing " +
      "the camera, so we clearly see their face and reaction. They are still in the same place, sitting or standing in " +
      "the same spot and facing the same direction in the room as before" + (rev.layout ? " — " : "."));
    if (rev.layout) parts.push(`HOW THE ROOM WAS SEEN BEFORE (from the old camera, which was behind them):\n${rev.layout}\n\n` +
      "Now the camera has moved to the other side and looks back at them. So: everything that was AHEAD of the old " +
      "camera (in front of the main character) is now behind the new camera and out of the picture; behind the main " +
      "character we now see the part of the room the old camera was standing in. Left and right swap: what was on the " +
      "left of the old picture is on the RIGHT of this one, and the other way round (a window on their left is on the " +
      "right side of this picture). Their desk or table is in front of them, between them and the camera. People who " +
      "were facing the same way as them now face the camera too. Draw this new side of the room in the same style, " +
      "lighting and time of day.");
  } else if (anchorImg && (shotIdx > 0 || (i > 0 && IG().continuity !== false))) {
    if (layout) parts.push(`LAYOUT OF ${anchorName.toUpperCase()} (measured from that image — the room's fixed facts):\n${layout}`);
    parts.push("SAME SPOTS (permanent rule): while this scene is in the same place as " + anchorName + ", every person " +
      "and object keeps the SAME spot relative to the gate, door, window, walls and each other as there" +
      (layout ? " (see LAYOUT above)" : "") + ": whoever was outside, in the opening or doorway, or inside stays exactly " +
      "there; an open gate or door stays open, on the same hinges, swung the same way. People only move as far as THIS " +
      "SCENE says (e.g. someone falls down where they stood, someone steps back a few steps). If THIS SCENE asks to see " +
      "what was behind the old camera (for example the building behind them when the last image looked out toward the " +
      "road), turn the camera around as asked — then left and right swap, but nobody changes side of the gate or door.");
    parts.push(`SAME SIDE OF THE ROOM (default camera rule, unless THIS SCENE asks to see the other way): while this scene is in the ` +
      `same place as ${anchorName}, the room, furniture and people are fixed exactly as there${layout ? " (see LAYOUT above)" : ""}, ` +
      "and the camera stays on the SAME SIDE of the room as in that image. It may move closer, pull back, slide left or " +
      "right, go higher or lower, or look over someone's shoulder — but never cross to the opposite side to look back. " +
      "So anyone whose BACK was toward the camera there is shown from behind, from the side in profile, or three-quarter " +
      "from behind here — never face-on from the front. To show their reaction, turn their HEAD toward what they notice " +
      "(e.g. toward the window) so we see their profile and expression from the side. Every desk, chair and table keeps " +
      "its position and still faces the same way; seated people stay in the same seat, sitting the right way round " +
      "(desk in front of them), with the window and door on the same side of them; the other people still face the same " +
      "way. Ignore this rule only if the narration clearly moves us to a different place or says someone turned around, " +
      "stood up or moved.");
  }
  parts.push(world
    ? "STYLE LOCK: the camera shot changes only the framing (angle and distance). Keep the drawing style (flat shapes, clean " +
      "outlines, simple character design) as in ART STYLE and the style examples — no painterly rendering, blur or photo " +
      "realism. This locks how things are drawn, NOT the mood: the darkness, shadows, dim or flickering lights, mist and " +
      "unsettling background details asked for in THE WORLD RIGHT NOW are wanted, never toned down to look plain or cozy."
    : "STYLE LOCK: the camera shot changes only the framing (angle and distance). Keep the drawing style (line work, color " +
      "palette and shading) exactly as described in ART STYLE and shown in the style examples — no dramatic lighting, glow, blur " +
      "or extra detail. This locks how things are drawn, not what the places look like.");
  // Always on, whatever the user's style text says: shine creeps in from detailed references and snowballs scene to scene.
  parts.push("FINISH (always): matte, flat cel coloring like the style examples. No glossy or shiny surfaces, no specular " +
    "highlights, no mirror-like wet or polished floors with reflections, no sparkles or glitter on glass, metal or cans, no " +
    "rim light or glow." +
    (has(/\b(glass|shatter\w*|shards?|smash\w*)\b/) ? " Broken glass is a few simple flat pale shapes with plain outlines." : "") +
    (has(/\b(rain\w*|storm\w*|wet|puddles?|drizzl\w*)\b/) ? " Rain is simple thin lines — the ground stays matte." : "") +
    " If a character reference or an earlier scene is drawn in a shinier, wetter, more " +
    "detailed or more realistic way, redraw it in this flat finish instead of copying that rendering.");
  // Weapons and tools vanish between shots unless the prompt insists they stay in hand.
  const ITEM = /\b(guns?|handguns?|pistols?|rifles?|shotguns?|revolvers?|(?:baseball )?bats?|crowbars?|shovels?|axes?|hatchets?|machetes?|knife|knives|swords?|spears?|pipes?|hammers?|wrench(?:es)?|batons?|clubs?|sticks?|poles?|broom(?: handle)?s?|flashlights?|torch(?:es)?|lanterns?|shields?)\b/gi;
  const items = [...new Set(state.project.scenes.slice(0, i + 1)
    .flatMap((s) => `${s.script || ""} ${s.visual || ""}`.match(ITEM) || []).map((w) => w.toLowerCase()))];
  if (i > 0 && items.length) parts.push("HELD ITEMS STAY (important): whatever each character was holding or carrying in the previous " +
    "scene images — a gun, bat, shovel, crowbar, flashlight or anything else — is still in the SAME character's hand, " +
    "drawn the same, in this image, even if this scene's narration doesn't mention it. It only changes when the story " +
    "says they dropped it, put it away, lost it, gave it to someone or used it up. Nobody suddenly has empty hands, " +
    "and nobody gains an item the story never gave them." +
    (items.length ? ` Items in this story so far: ${items.join(", ")}.` : ""));
  const holding = heldItemsRule(i, chars);
  if (holding) parts.push(holding);
  parts.push(undead
    ? "ONLY WHO IS THERE: draw only the characters this scene's narration names and those still present from the " +
      "previous scene. Do not add extra infected, zombies, creatures or bystanders that the story hasn't put here — the " +
      "rules above that mention infected or zombies only describe how to draw them when they ARE in the scene. Someone is " +
      "only a zombie or infected if the story says so or their own CHARACTER reference sheet shows them that way: living people who turn hostile or violent (survivors, strangers, " +
      "raiders) stay normal living humans and look exactly as they did in the previous scene."
    : "ONLY WHO IS THERE: draw only the people this scene's narration names and those still present from the previous " +
      "scene. Nobody is a zombie, infected or a monster: anyone acting strange, violent or hostile is still a normal " +
      "living human, drawn like everyone else.");
  if (watching) parts.push("WHERE EVERYONE IS: keep every character where the story puts them. If the previous image showed something the " +
    "main character was watching (for example through a window or from a distance), the main character is still where they " +
    "were watching from — not out there — unless the narration says they moved. The people who were in the room with them " +
    "(coworkers, friends, anyone at the desks or table) stay in that room too: the people seen OUTSIDE — in the street, " +
    "across the road, below the window — are different strangers with their own faces, hair and clothes, never copies of " +
    "the people indoors, unless the narration names them out there.");
  parts.push("FOCUS: make the main subject of THIS SCENE's narration the center of attention (for example the event being noticed, " +
    "or the action happening). The main character does not have to be in the middle of the frame, and may be only partly " +
    "visible or not visible at all when the shot calls for it.");
  if (shotIdx > 0) parts.push("SAME LOOKS AS SHOT 1 (most important rule for this image): this is the same moment as " +
    "shot 1, so every person, creature and monster in it looks EXACTLY as in shot 1. Anyone or anything without its own " +
    "CHARACTER SHEET — above all creatures and monsters — is copied from shot 1 alone: the same skin color, body build, " +
    "muscles and size, the same head, eyes, mouth, teeth, tongue, claws and hands. Group sheets (infected, students and " +
    "so on) only describe the ordinary members of that group as shot 1 shows them; never redraw a creature or monster " +
    "from shot 1 with a group sheet's skin color, face or body. A closer camera shows the same design bigger, never a " +
    "tamer, slimmer, smaller or more human version of it.");
  if (undead && shotIdx > 0) parts.push("SCALE (important): everyone keeps the size and build they have in shot 1 — the same " +
    "height next to each other, the same bulk, the same arm, hand and claw size. Do not shrink, slim or enlarge anyone.");
  else if (undead) parts.push("SCALE (important): infected, zombies and creatures that were once human are exactly as tall and as slim as " +
    "the other characters in this image — the same height, build and body proportions as the series' own people — unless " +
    "the story says they are giant. If a reference draws one as a realistic, muscular adult, that is only its design (head, " +
    "skin, growths, torn clothes); shrink and slim its body to the series' body type so its head is level with the others' " +
    "when standing, its arms and hands no bigger than theirs. Everyone keeps their normal size next to doors, shelves and " +
    "cars. A scary or powerful moment is shown with the camera (closer, lower angle), never by enlarging anyone.");
  if (farView) parts.push("DISTANCE AND SCALE (important): people shrink with distance exactly like cars, trees and buildings around them, " +
    "and always keep real-world proportions to them: a standing adult is about as tall as a car's roof, about a third of a " +
    "car's length, and a little shorter than a doorway. Seen from an upper floor or a roof (looking down through a window, " +
    "from a balcony), everyone in the street is FAR away: small figures, each one shorter than a car is wide, their faces " +
    "only a few simple marks. Never enlarge distant people so their faces read — the series' big round heads are drawn " +
    "small too. Only people right beside the camera are drawn big.");
  if (several) parts.push(crowdRule(undead));
  // Backpacks creep in from reference images and style examples. Who has one is decided by what the previous
  // scene images actually show (scanned before generating), or by the story mentioning a bag.
  const BAG = /\b(back ?packs?|rucksacks?|knapsacks?|duffel|bags?)\b/i;
  const bagInStory = BAG.test(`${scenePrompt} ${state.project.scenes[i]?.script || ""}`) ||
    state.project.scenes.slice(0, i).some((s) => BAG.test(s.script || ""));
  // The story putting bags down beats the previous images: they'd otherwise copy the bags straight back on.
  const dropped = bagsPutDown(i);
  const droppedWho = dropped ? dropped.who.map((c) => (c.name || "").toLowerCase().trim()) : [];
  const seenBags = previousBags(i).filter((b) => !dropped ||
    (droppedWho.length && !droppedWho.some((n) => n && (b.who.toLowerCase().includes(n) || n.includes(b.who.toLowerCase())))));
  if (dropped) parts.push(`BAGS PUT DOWN (important): in ${sceneLabel(dropped.at)} the narration says “${dropped.sentence}”, ` +
    `and nothing since says they picked them up again. ${droppedWho.length
      ? `So ${dropped.who.map((c) => (c.name || "the main character").trim()).join(" and ")} wear NO backpack or bag now`
      : "So nobody wears a backpack or bag now"} — even though earlier scene images show them with one. Draw their ` +
    "backs and shoulders without straps. Their bags are only visible if we are in the place where they left them, set on the floor.");
  if (seenBags.length) parts.push("BAGS (continuity): the previous scene images show these people with bags — keep " +
    "exactly these bags on exactly these people whenever they appear here: " +
    seenBags.map((b) => `${b.who} — ${b.bag}`).join("; ") + ". " +
    (bagInStory ? "" : "Everyone else has NO backpack or bag (do not add bags from reference images or style examples)."));
  else if (!bagInStory) parts.push("NO BAGS: nobody in this image wears or carries a backpack, bag or satchel — not the main " +
    "character, not anyone else — even if a reference image, style example or earlier image shows one. Remove it and " +
    "draw their back and shoulders without straps.");
  const bagsAllowed = bagInStory || seenBags.length > 0;
  parts.push("COMPOSITION: exactly 16:9 widescreen (1672x941), not 3:2. Keep the important action inside the frame with a little margin.");
  // With a world mood, drop the "avoid" items that would forbid it (dramatic lighting, light sources, rain, detailed backgrounds).
  const avoid = (ART.avoid || "").split(",").map((s) => s.trim())
    .filter((s) => s && !(world && /dramatic lighting|glowing light|light rays|rain|detailed rendering|detailed textures/i.test(s))).join(", ");
  const never = [avoid, bagsAllowed ? "" : "backpacks or bags on anyone", IG().no_text ? "any text, letters, captions, speech bubbles, logos or watermarks" : ""].filter(Boolean);
  if (never.length) parts.push(`NEVER DRAW: ${never.join("; ")}.`);
  return parts.join("\n\n");
}
const sceneReferences = (i, promptText, shotIdx = 0) => referencePlan(i, promptText, shotIdx).files;

/* Start one generation and resolve with the new image path. */
/* The previous two scene images (same ones used as continuity references). */
function bagScanImages(i) {
  return [sceneAt(i - 2), sceneAt(i - 1)].filter((sc) => sc && sc.image && !state.missing.has(sc.image)).map((sc) => sc.image);
}
/* Who wears a bag in those images, from scans already done (merged, one entry per person). */
function previousBags(i) {
  const out = [], seen = new Set();
  for (const img of bagScanImages(i).reverse()) {        // most recent scene first
    for (const b of ig.bagScans[img] || []) {
      const k = b.who.toLowerCase();
      if (!seen.has(k)) { seen.add(k); out.push(b); }
    }
  }
  return out;
}
/* The latest sentence up to scene i that has people putting their bags down ("you and Maya put your bags down",
   "she drops her backpack"), unless a later one has them picked up again ("you take your bags into the hall").
   Returns { at, sentence, who } — who is the characters it names ("you" = main), empty when it names no one. */
function bagsPutDown(i) {
  const BAGW = /\b(back ?packs?|rucksacks?|knapsacks?|duffels?|bags?)\b/i;
  const OFF = [/\b(down|aside|behind)\b/i, /\b(take|takes|took|taking|shrug\w*|slip\w*)\b(?:\s+\w+){0,3}\s+off\b/i,
    /\b(drop\w*|leav\w*|left|stash\w*|set|sets|put|puts|lay|lays|laid|dump\w*)\b(?:\s+\w+){0,2}\s+(back ?packs?|rucksacks?|knapsacks?|duffels?|bags?)\b/i];
  const ON = /\b(pick\w*|grab\w*|shoulder\w*|carr(?:y|ies|ied|ying)|bring\w*|brought|sling\w*|slung|take|takes|took|taking|wear\w*|put\w* on)\b/i;
  let found = null;
  state.project.scenes.slice(0, i + 1).forEach((sc, k) => {
    for (const sentence of (sc.script || "").split(/(?<=[.!?])\s+|\n+/)) {
      if (!BAGW.test(sentence)) continue;
      if (OFF.some((r) => r.test(sentence))) {
        const narrator = /\b(you|your|i|me|my|we|our)\b/i.test(sentence);
        const who = usableCharacters().filter((c) => (c.main && narrator) || nameMentioned(sentence, c.name));
        found = { at: k, sentence: sentence.trim(), who };
      } else if (ON.test(sentence)) found = null;
    }
  });
  return found;
}
/* The story has someone carrying a bag by scene i (then bags in references are fine). */
function bagsInStory(i) {
  const BAG = /\b(back ?packs?|rucksacks?|knapsacks?|duffel|bags?)\b/i;
  return state.project.scenes.slice(0, i + 1).some((s) => BAG.test(`${s.script || ""} ${s.visual || ""} ${s.image_prompt || ""}`));
}
/* Ask ChatGPT (via Codex) to look at the previous scene images for backpacks. Cached per image. */
async function scanPreviousBags(i, onStage, shotIdx = 0, scenePrompt = "") {
  const people = usableCharacters().map((c) => ({ name: c.name || "", description: c.description || "" }));
  for (const c of presentCharacters(i, scenePrompt || defaultScenePrompt(state.project.scenes[i])).all) {
    const sheet = (c.images || []).find((f) => !state.missing.has(f));
    if (!sheet || !(c.name || "").trim() || ig.looks[sheet] !== undefined) continue;
    if (onStage) onStage({ stage: `Reading ${c.name.trim()}'s character sheet…`, progress: 0.02 });
    try { ig.looks[sheet] = (await api("/api/imagegen/look", { image: sheet, name: c.name.trim(), group: isGroupChar(c) })).look || ""; }
    catch (e) { console.warn("Character sheet read failed:", e); }
  }
  const anchorImgs = continuesPrevious(i, shotIdx) ? editAnchors(i).list.map((a) => a.img) : [];
  const own = shotIdx > 0 && state.project.scenes[i]?.image;   // an extra shot is laid out from its shot 1
  // The art-style examples are checked too (once per app session), so ones with backpacks can be left out.
  const imgs = [...bagScanImages(i), ...anchorImgs, ...(own && !state.missing.has(own) ? [own] : []), ...(bagsInStory(i) ? [] : ART.images)];
  for (const img of [...new Set(imgs)]) {
    if (ig.bagScans[img] && ig.layoutScans[img] !== undefined && ig.focusCrops[img] !== undefined) continue;
    if (onStage) onStage({ stage: "Checking the previous image (layout, backpacks)…", progress: 0.02 });
    const from = [...state.project.scenes, ...(EP.chain[0]?.scenes || [])].find((s) => s && s.image === img);
    const context = from ? [from.script, from.visual, from.characters].filter((x) => (x || "").trim()).join("\n") : "";
    try {
      const r = await api("/api/imagegen/bags", { image: img, people, context });
      ig.bagScans[img] = r.people || [];
      ig.layoutScans[img] = r.layout || "";
      ig.focusCrops[img] = r.focus_crop || "";
    } catch (e) {
      console.warn("Backpack check failed:", e);   // fall back to the story-text rule for this image
    }
  }
}

/* Each character's skin color measured from their sheet ("exactly #F0D9D2" in the look), so the server can re-color
   the generated image to it. A group sheet (the students) is the color for every unnamed person ("*"). */
function skinTargets(i, scenePrompt) {
  const out = [];
  for (const c of presentCharacters(i, scenePrompt).all) {
    if (isUndeadChar(c)) continue;
    const sheet = (c.images || []).find((f) => !state.missing.has(f)) || "";
    const m = /exactly (#[0-9a-f]{6})/i.exec(ig.looks[sheet] || "");
    if (m) out.push({ name: isGroupChar(c) ? "*" : (c.name || "").trim(), hex: m[1] });
  }
  return out;
}
async function runImageJob(i, scenePrompt, onStage, retry = 0, shotIdx = 0) {
  await loadArtStyle();     // re-read the artstyle folder and rules.txt right before every image
  await loadEpisodeContext();
  await scanPreviousBags(i, onStage, shotIdx, scenePrompt);
  const job = await api("/api/imagegen/jobs", { prompt: fullImagePrompt(i, scenePrompt, retry, shotIdx), landscape: true,   // always 16:9
    references: sceneReferences(i, scenePrompt, shotIdx) });
  ig.job = job;
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      const j = await api(`/api/imagegen/jobs/${job.id}`);
      if (onStage) onStage(j);
      if (j.state === "done") return j.result.path;
      if (j.state === "cancelled") throw Object.assign(new Error("Stopped."), { cancelled: true });
      if (j.state === "error") throw new Error(j.error || "Image generation failed.");
    }
  } finally { ig.job = null; }
}

function setSceneImage(sc, path, note) {
  const before = { image: sc.image, image_name: sc.image_name };
  sc.image = path;
  sc.image_name = "ChatGPT image";
  state.missing.delete(path);
  markDirty(); renderScenes();
  if (note) toast(note, "Undo", () => { Object.assign(sc, before); markDirty(); renderScenes(); }, 10000);
}

function openImageModal(i) {
  ig.modalIndex = i;
  setImageBusy(false);
  selectShot(0);
  $("#imgModal").hidden = false;
  if (!ig.status?.ready) $("#imgStatusLine").textContent = ig.status ? `⚠ ${ig.status.message}` : "";
}

/* Shot tabs: shot 1 is the scene image; shots 2-3 are extra camera angles of the same moment. */
const shotAttempts = new Map();     // "sceneId:shot" -> generated paths, kept while the app is open
const attemptKey = (sc, k) => `${sc.id}:${k}`;
function addAttemptThumb(path) {
  const im = document.createElement("img");
  im.src = imgUrl(path); im.dataset.path = path; im.title = "Use this version";
  im.onclick = () => showAttempt(path);
  $("#imgAttempts").appendChild(im);
}
function selectShot(k) {
  const i = ig.modalIndex, sc = state.project.scenes[i], extra = k > 0 ? extraShots(sc)[k - 1] : null;
  ig.shotIdx = k; ig.chosen = null;
  if (!shotAttempts.has(attemptKey(sc, k))) shotAttempts.set(attemptKey(sc, k), []);
  ig.attempts = shotAttempts.get(attemptKey(sc, k));
  const img = k > 0 ? extra?.image : sc.image;
  $("#imgTitle").textContent = k > 0 ? `Scene ${i + 1} — shot ${k + 1}` : `Scene ${i + 1} image`;
  $("#imgCurrent").innerHTML = img && !state.missing.has(img) ? `<img src="${imgUrl(img)}" alt="">` : `<span class="muted small">No image yet</span>`;
  $("#imgNew").innerHTML = `<span class="muted small">Click Generate</span>`;
  $("#imgAttempts").innerHTML = "";
  ig.attempts.forEach(addAttemptThumb);
  $("#imgPrompt").value = k > 0 ? (extra?.prompt || defaultShotPrompt(sc, k)) : defaultScenePrompt(sc);
  $("#imgUse").disabled = true;
  $("#imgGenerate").textContent = ig.attempts.length ? "🎨 Generate again" : "🎨 Generate";
  if (ig.attempts.length) showAttempt(ig.attempts[ig.attempts.length - 1]);
  renderShotTabs();
  renderShotPicker();
  renderImageChars();
  updateImagePromptPreview();
}
function renderShotTabs() {
  const i = ig.modalIndex, sc = state.project.scenes[i], box = $("#imgShotTabs");
  const thumb = (p) => (p && !state.missing.has(p) ? `<img src="${imgUrl(p)}" alt="">` : "");
  box.innerHTML = "";
  [sc.image, ...extraShots(sc).map((s) => s.image)].forEach((img, k) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = k === ig.shotIdx ? "active" : "";
    b.innerHTML = `${thumb(img)}Shot ${k + 1}${k === 0 ? " (main)" : ""}`;
    b.onclick = () => selectShot(k);
    box.appendChild(b);
  });
  if (1 + extraShots(sc).length < MAX_SHOTS) {
    const add = document.createElement("button");
    add.type = "button"; add.className = "shot-add";
    add.textContent = "+ Add shot";
    add.title = sc.image ? "Another camera angle of the same moment" : "Make shot 1 (the scene image) first";
    add.disabled = !sc.image;
    add.onclick = () => {
      sc.shots = [...extraShots(sc), { image: null, prompt: "", shot: null }];
      markDirty(); renderScenes();
      selectShot(sc.shots.length);
    };
    box.appendChild(add);
  }
  if (ig.shotIdx > 0) {
    const rm = document.createElement("button");
    rm.type = "button"; rm.className = "shot-remove";
    rm.textContent = `🗑 Remove shot ${ig.shotIdx + 1}`;
    rm.onclick = () => {
      const before = extraShots(sc).slice();
      sc.shots = before.filter((_, n) => n !== ig.shotIdx - 1);
      markDirty(); renderScenes();
      selectShot(0);
      toast("Shot removed.", "Undo", () => { sc.shots = before; markDirty(); renderScenes(); if (ig.modalIndex === i) selectShot(0); }, 8000);
    };
    box.appendChild(rm);
  }
}

function renderShotPicker() {
  const i = ig.modalIndex, sc = state.project.scenes[i], sel = $("#imgShot");
  if (ig.shotIdx > 0) {                 // an extra shot: its own camera, different from shot 1 by default
    const extra = extraShots(sc)[ig.shotIdx - 1];
    const keep = extra.shot; extra.shot = null; const auto = extraShotType(i, ig.shotIdx); extra.shot = keep;
    sel.innerHTML = `<option value="">Auto — ${SHOTS[auto][0]}</option>` +
      Object.entries(SHOTS).map(([k, [label]]) => `<option value="${k}">${label}</option>`).join("");
    sel.value = SHOTS[extra.shot] ? extra.shot : "";
    return;
  }
  const auto = (() => { const keep = sc.shot; sc.shot = null; const s = sceneShot(i); sc.shot = keep; return s; })();
  const fromVisual = CAMERA_WORDS.test(sc.visual || "");
  sel.innerHTML = `<option value="">Auto — ${fromVisual ? "as the Visual text says" : SHOTS[auto][0]}</option>` +
    Object.entries(SHOTS).map(([k, [label]]) => `<option value="${k}">${label}</option>`).join("");
  sel.value = SHOTS[sc.shot] ? sc.shot : "";
}
$("#imgShot").addEventListener("change", (e) => {
  const sc = state.project.scenes[ig.modalIndex];
  if (ig.shotIdx > 0) extraShots(sc)[ig.shotIdx - 1].shot = e.target.value || null;
  else sc.shot = e.target.value || null;
  markDirty();
  updateImagePromptPreview();
});

function renderImageChars() {
  const i = ig.modalIndex, box = $("#imgChars"), chars = usableCharacters();
  // Extra shots show who is in shot 1 (same moment) and use its characters, so there is nothing to pick here —
  // and a change here would also change shot 1's characters.
  $("#imgCharsField").hidden = !chars.length || ig.shotIdx > 0;
  $("#imgShotHint").textContent = ig.shotIdx > 0
    ? "Auto picks an angle different from shot 1 — the people are the ones in shot 1"
    : "changes every scene so images don't repeat";
  box.innerHTML = "";
  const active = new Set(sceneCharacters(i, $("#imgPrompt").value).map((c) => c.id));
  chars.forEach((c) => {
    const l = document.createElement("label");
    l.className = "toggle";
    l.innerHTML = `<input type="checkbox"> ${(c.name || "Unnamed character").replace(/</g, "&lt;")}${c.main ? " (main)" : ""}`;
    const cb = l.querySelector("input");
    cb.checked = active.has(c.id);
    cb.onchange = () => {
      const sc = state.project.scenes[i];
      const now = new Set(sceneCharacters(i, $("#imgPrompt").value).map((x) => x.id));
      if (cb.checked) now.add(c.id); else now.delete(c.id);
      sc.image_characters = [...now];
      markDirty();
      updateImagePromptPreview();
    };
    box.appendChild(l);
  });
}

function updateImagePromptPreview() {
  if (ig.modalIndex === null) return;
  const text = $("#imgPrompt").value || "";
  $("#imgFullPrompt").textContent = fullImagePrompt(ig.modalIndex, text, 0, ig.shotIdx || 0);
  const plan = referencePlan(ig.modalIndex, text, ig.shotIdx || 0);
  const box = $("#imgRefsUsed");
  box.innerHTML = "";
  plan.files.forEach((p, n) => {
    const f = document.createElement("figure");
    f.innerHTML = p.grid   // several character sheets sent as one grid image
      ? `<div class="ref-grid" style="display:grid;grid-template-columns:repeat(${p.grid.length > 4 ? 3 : 2},1fr);gap:1px">${p.grid.map((g) =>
          `<img src="${imgUrl(g)}" alt="" style="width:100%;height:auto;aspect-ratio:16/10;object-fit:cover">`).join("")}</div>
         <figcaption>Image ${n + 1} · ${p.grid.length} characters</figcaption>`
      : `<img src="${imgUrl(p)}" alt=""><figcaption>Image ${n + 1}</figcaption>`;
    box.appendChild(f);
  });
  $("#imgRefNote").textContent = plan.files.length
    ? `${plan.files.length} reference image${plan.files.length === 1 ? "" : "s"} attached — each one is explained in the prompt.`
    : "Tip: add style examples and your characters in Settings → Scene images so ChatGPT matches your series.";
}
$("#imgPrompt").addEventListener("input", updateImagePromptPreview);

function setImageBusy(busy, text) {
  $("#imgProgress").hidden = !busy;
  $("#imgCancel").hidden = !busy;
  $("#imgGenerate").disabled = busy;
  if (text) $("#imgProgressText").textContent = text;
  $("#imgStatusLine").textContent = busy ? "You can close this window; generation continues." : "";
}

function showAttempt(path) {
  ig.chosen = path;
  $("#imgNew").innerHTML = `<img src="${imgUrl(path)}" alt="">`;
  $("#imgUse").disabled = false;
  document.querySelectorAll("#imgAttempts img").forEach((im) => im.classList.toggle("active", im.dataset.path === path));
}

$("#imgGenerate").addEventListener("click", async () => {
  const i = ig.modalIndex, sc = state.project.scenes[i], k = ig.shotIdx || 0;
  const extra = k > 0 ? extraShots(sc)[k - 1] : null;
  const prompt = $("#imgPrompt").value.trim();
  if (!prompt) { toast("Describe what to draw first."); return; }
  if (extra) extra.prompt = prompt; else sc.image_prompt = prompt;
  markDirty();
  const t0 = Date.now();
  const tick = setInterval(() => $("#imgProgressText").textContent = `Generating with ChatGPT… ${Math.round((Date.now() - t0) / 1000)} s`, 1000);
  setImageBusy(true, "Starting…");
  markSceneGenerating(sc.id, true);
  try {
    if (!shotAttempts.has(attemptKey(sc, k))) shotAttempts.set(attemptKey(sc, k), []);
    const list = shotAttempts.get(attemptKey(sc, k));
    const path = await runImageJob(i, prompt, undefined, list.length, k);
    list.push(path);
    const here = !$("#imgModal").hidden && ig.modalIndex === i && (ig.shotIdx || 0) === k;
    // An extra shot that has no picture yet keeps its first one right away (nothing to compare it with).
    const autoKeep = extra && !extra.image;
    if (autoKeep) { extra.image = path; state.missing.delete(path); markDirty(); renderScenes(); }
    if (here) {
      addAttemptThumb(path);
      showAttempt(path);
      if (autoKeep) {
        $("#imgCurrent").innerHTML = `<img src="${imgUrl(path)}" alt="">`;
        renderShotTabs();
        toast(`Scene ${i + 1}: shot ${k + 1} saved.`);
      }
    } else if (!$("#imgModal").hidden && ig.modalIndex === i) {
      // Still in this scene's window, on another tab: the new picture waits in its own tab.
      toast(`Scene ${i + 1}: shot ${k + 1} is ready${autoKeep ? " and saved" : " — open its tab to use it"}.`);
    } else if (extra) { if (!autoKeep) { extra.image = path; markDirty(); renderScenes(); } toast(`Scene ${i + 1}: shot ${k + 1} applied.`); }
    else setSceneImage(sc, path, `Scene ${i + 1}: new image applied.`);   // window was closed: apply directly
    $("#imgGenerate").textContent = "🎨 Generate again";
  } catch (e) {
    if (!e.cancelled) showMessage("Image generation failed", e.message);
  } finally {
    clearInterval(tick);
    setImageBusy(false);
    markSceneGenerating(sc.id, false);
  }
});
$("#imgCancel").addEventListener("click", () => { if (ig.job) api(`/api/imagegen/jobs/${ig.job.id}/cancel`, {}); });
/* Upload your own picture for the shot that is open (shot 1 or an extra shot) and use it right away. */
$("#imgUpload").addEventListener("click", () => { $("#imgUploadInput").value = ""; $("#imgUploadInput").click(); });
$("#imgUploadInput").addEventListener("change", async (e) => {
  const file = e.target.files[0], sc = state.project.scenes[ig.modalIndex];
  if (!file || !sc) return;
  try {
    const [u] = await uploadFiles([file]);
    ig.attempts.push(u.path); addAttemptThumb(u.path);
    showAttempt(u.path);
    $("#imgUse").click();
  } catch (err) { showMessage("Could not upload image", err.message); }
});
$("#imgUse").addEventListener("click", () => {
  const sc = state.project.scenes[ig.modalIndex];
  if (!ig.chosen || !sc) return;
  if (ig.shotIdx > 0) {                 // an extra shot: stay in the window so the next shot can be made
    extraShots(sc)[ig.shotIdx - 1].image = ig.chosen;
    state.missing.delete(ig.chosen);
    markDirty(); renderScenes();
    toast(`Scene ${ig.modalIndex + 1}: shot ${ig.shotIdx + 1} saved.`);
    selectShot(ig.shotIdx);
    return;
  }
  setSceneImage(sc, ig.chosen, `Scene ${ig.modalIndex + 1}: new image applied.`);
  $("#imgModal").hidden = true;
  ig.modalIndex = null;
});

function markSceneGenerating(id, on) {
  const btn = document.querySelector(`.scene[data-id="${id}"] .act-image`);
  if (btn) { btn.classList.toggle("busy-gen", on); btn.textContent = on ? "🎨 Generating…" : "🎨 Image"; }
}

/* "Generate [N] missing": fill the first N scenes that have no (or a missing) image, one after another. */
try { const saved = localStorage.getItem("storycraft.genCount"); if (saved) $("#genCount").value = saved; } catch { /* default 5 */ }
$("#genCount").addEventListener("change", (e) => { try { localStorage.setItem("storycraft.genCount", e.target.value); } catch { /* ignore */ } });
$("#btnGenMissing").addEventListener("click", async () => {
  const btn = $("#btnGenMissing");
  if (ig.bulk?.kind === "shots") { toast("Shots are being generated. Wait for it to finish or stop it first."); return; }
  if (ig.bulk) { ig.bulk.stop = true; if (ig.job) api(`/api/imagegen/jobs/${ig.job.id}/cancel`, {}); return; }
  const count = $("#genCount").value;
  const all = state.project.scenes.filter((s) => !s.image || state.missing.has(s.image));
  const todo = count === "all" ? all : all.slice(0, +count);   // the first N without an image, in story order
  if (!todo.length) { toast("Every scene already has an image. Use 🎨 Image on a scene to replace one."); return; }
  if ((await refreshImageStatus()).ready === false) { showMessage("ChatGPT isn't connected", ig.status.message); return; }
  if (todo.some((s) => !(s.script || "").trim() && !(s.image_prompt || "").trim())) {
    showMessage("Some scenes have no narration", "Add narration (or an image prompt) to every scene first, so ChatGPT knows what to draw."); return;
  }
  ig.bulk = { stop: false, kind: "missing" };
  $("#genCount").disabled = true; $("#btnGenShots").disabled = true;
  let done = 0;
  try {
    for (const sc of todo) {
      if (ig.bulk.stop) break;
      const i = state.project.scenes.indexOf(sc);
      if (i < 0) continue;
      btn.textContent = `■ Stop (${done + 1}/${todo.length})`;
      setProgress(`Generating image for scene ${i + 1} (${done + 1} of ${todo.length})…`, done / todo.length);
      markSceneGenerating(sc.id, true);
      try {
        const path = await runImageJob(i, defaultScenePrompt(sc));
        setSceneImage(sc, path);
        done++;
      } finally { markSceneGenerating(sc.id, false); }
    }
    setProgress(ig.bulk.stop ? `Stopped after ${done} image${done === 1 ? "" : "s"}.` : `Generated ${done} image${done === 1 ? "" : "s"}.`, 1);
  } catch (e) {
    const n = `${done} image${done === 1 ? "" : "s"}`;
    if (e.cancelled) setProgress(`Stopped after ${n}.`, 0);
    else {
      showMessage("Image generation failed", `${e.message}

${n} ${done === 1 ? "was" : "were"} generated before this.`);
      setProgress(`Generated ${n}.`, 0);
    }
  } finally {
    ig.bulk = null;
    $("#genCount").disabled = false; $("#btnGenShots").disabled = false;
    btn.textContent = "🎨 Generate";
  }
});

/* "Add shots [N] per scene": give every scene that has its main image N shots in total (or only the ticked
   scenes), generating the missing extra shots one after another. Existing shots are never replaced. */
try { const saved = localStorage.getItem("storycraft.extraShots"); if (saved) $("#shotsPerScene").value = saved; } catch { /* default 1 */ }
$("#shotsPerScene").addEventListener("change", (e) => { try { localStorage.setItem("storycraft.extraShots", e.target.value); } catch { /* ignore */ } });
$("#btnGenShots").addEventListener("click", async () => {
  const btn = $("#btnGenShots");
  if (ig.bulk?.kind === "shots") { ig.bulk.stop = true; if (ig.job) api(`/api/imagegen/jobs/${ig.job.id}/cancel`, {}); return; }
  if (ig.bulk) { toast("Images are already being generated. Wait for it to finish or stop it first."); return; }
  // The dropdown is the number of EXTRA shots (1 = main image + 1 more); want = total shots per scene.
  const want = Math.min(MAX_SHOTS, 1 + Math.max(1, +$("#shotsPerScene").value || 1));
  const picked = bulk_sel.ids.size ? state.project.scenes.filter((s) => bulk_sel.ids.has(s.id)) : state.project.scenes;
  const hasMain = (s) => s.image && !state.missing.has(s.image);
  const needs = (s) => {   // extra shot slots (k = 1..want-1) that have no picture yet
    const out = [];
    for (let k = 1; k < want; k++) { const x = extraShots(s)[k - 1]; if (!x || !x.image || state.missing.has(x.image)) out.push(k); }
    return out;
  };
  const jobs = picked.filter(hasMain).flatMap((sc) => needs(sc).map((k) => ({ sc, k })));
  const noMain = picked.filter((s) => !hasMain(s)).length;
  if (!jobs.length) {
    toast(noMain && noMain === picked.length ? "Make the main images first (🎨 Generate missing), then add shots."
      : `Every ${bulk_sel.ids.size ? "ticked " : ""}scene already has ${want - 1} extra shot${want === 2 ? "" : "s"}.`);
    return;
  }
  if ((await refreshImageStatus()).ready === false) { showMessage("ChatGPT isn't connected", ig.status.message); return; }
  ig.bulk = { stop: false, kind: "shots" };
  $("#shotsPerScene").disabled = true; $("#btnGenMissing").disabled = true;
  let done = 0;
  try {
    for (const { sc, k } of jobs) {
      if (ig.bulk.stop) break;
      const i = state.project.scenes.indexOf(sc);
      if (i < 0 || !hasMain(sc)) continue;
      // Make sure slots 1..k exist (earlier ones may be filled by this same run).
      sc.shots = extraShots(sc).slice();
      while (sc.shots.length < k) sc.shots.push({ image: null, prompt: "", shot: null });
      const slot = sc.shots[k - 1];
      if (slot.image && !state.missing.has(slot.image)) continue;
      btn.textContent = `■ Stop (${done + 1}/${jobs.length})`;
      setProgress(`Scene ${i + 1}: generating shot ${k + 1} (${done + 1} of ${jobs.length})…`, done / jobs.length);
      markSceneGenerating(sc.id, true);
      try {
        const prompt = (slot.prompt || "").trim() || defaultShotPrompt(sc, k);
        const path = await runImageJob(i, prompt, undefined, 0, k);
        slot.image = path;
        state.missing.delete(path);
        const key = attemptKey(sc, k);
        if (!shotAttempts.has(key)) shotAttempts.set(key, []);
        shotAttempts.get(key).push(path);
        markDirty(); renderScenes();
        done++;
      } finally { markSceneGenerating(sc.id, false); }
    }
    setProgress(ig.bulk.stop ? `Stopped after ${done} shot${done === 1 ? "" : "s"}.` : `Generated ${done} extra shot${done === 1 ? "" : "s"}.`, 1);
    if (!ig.bulk.stop && noMain) toast(`${noMain} scene${noMain === 1 ? " was" : "s were"} skipped because ${noMain === 1 ? "it has" : "they have"} no main image yet.`);
  } catch (e) {
    const n = `${done} shot${done === 1 ? "" : "s"}`;
    if (e.cancelled) setProgress(`Stopped after ${n}.`, 0);
    else {
      showMessage("Shot generation failed", `${e.message}\n\n${n} ${done === 1 ? "was" : "were"} generated before this. Click 🎬 Add shots again to continue where it stopped.`);
      setProgress(`Generated ${n}.`, 0);
    }
  } finally {
    // Drop empty shot slots this run created but never filled (e.g. after Stop).
    for (const { sc } of jobs) if (Array.isArray(sc.shots)) {
      while (sc.shots.length && !sc.shots[sc.shots.length - 1].image && !(sc.shots[sc.shots.length - 1].prompt || "").trim()) sc.shots.pop();
    }
    renderScenes();
    ig.bulk = null;
    $("#shotsPerScene").disabled = false; $("#btnGenMissing").disabled = false;
    btn.textContent = "🎬 Add shots";
  }
});

/* ---------------------------------------------------------------- full script import */
const fullScript = { result: null, parts: [], titles: [], boundaries: [], edited: new Set() };
const BOUNDARY_LABEL = { paragraph: "paragraph break", sentence: "sentence break", clause: "splits a sentence at a comma",
  word: "splits between words", manual: "moved by you" };
const EMPTY_ASSIGN = `<div class="empty-pairs">Paste your script, then click <b>Auto assign to scenes</b>.<br>Nothing changes in your project until you click Apply.</div>`;

$("#btnFullScript").addEventListener("click", () => {
  fullScript.result = null; fullScript.parts = [];
  $("#assignList").innerHTML = EMPTY_ASSIGN;
  $("#assignNote").hidden = true; $("#assignWarnings").hidden = true;
  $("#btnApplyScript").disabled = true;
  $("#btnApplyScript").textContent = "Apply to scenes";
  $("#wordCheck").textContent = "";
  updateScriptStats();
  $("#scriptModal").hidden = false;
  $("#fullScript").focus();
});

function updateScriptStats() {
  const text = $("#fullScript").value;
  const n = state.project.scenes.length;
  if (!text.trim()) {
    $("#scriptStats").innerHTML = n
      ? `Your project has <b>${n}</b> scene${n === 1 ? "" : "s"}. Paste the full narration above.`
      : `Your project has no scenes yet. Add your images first so the script can be divided across them.`;
    return;
  }
  const a = ScriptSplit.analyse(text);
  const kind = a.labeled
    ? `<b>${a.sections.length}</b> labeled scene${a.sections.length === 1 ? "" : "s"} detected`
    : `no scene labels, so it will be divided into <b>${n}</b> part${n === 1 ? "" : "s"} (one per image)`;
  $("#scriptStats").innerHTML = `<b>${a.words}</b> words · ${a.paragraphs} paragraph${a.paragraphs === 1 ? "" : "s"} · ${kind} · project has <b>${n}</b> image${n === 1 ? "" : "s"}`;
}
$("#fullScript").addEventListener("input", updateScriptStats);

$("#btnAutoAssign").addEventListener("click", () => {
  const text = $("#fullScript").value;
  if (!text.trim()) { toast("Paste your script first."); return; }
  const r = ScriptSplit.assign(text, state.project.scenes.length);
  fullScript.result = r;
  fullScript.parts = r.parts.slice();
  fullScript.titles = r.titles.slice();
  fullScript.boundaries = r.boundaries.slice();
  fullScript.edited = new Set();
  const note = $("#assignNote");
  note.hidden = false;
  if (r.mode === "labeled" && !r.parts.length) {
    note.hidden = true;
  } else if (r.mode === "labeled") {
    note.className = "assign-note";
    note.textContent = "✓ Assigned by the scene labels in your script (SCENE 1 → scene 1, and so on). Headings are not spoken.";
  } else {
    note.className = "assign-note estimate";
    note.textContent = "≈ Estimated split. Your script has no scene labels, so it was divided in order using paragraphs, sentences and estimated speaking time. "
      + "The images were NOT analysed (no local image-understanding model is installed), so check that each narration matches its picture. Use ▲ / ▼ to shift a boundary.";
  }
  const w = $("#assignWarnings");
  w.hidden = !r.warnings.length;
  w.innerHTML = r.warnings.map((x) => `<div>⚠ ${escapeHtml(x)}</div>`).join("");
  if (!r.parts.length) { $("#assignList").innerHTML = EMPTY_ASSIGN; $("#btnApplyScript").disabled = true; return; }
  renderAssignments();
  $("#btnApplyScript").disabled = false;
});

function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }

/* "Scenes 1–10" from [0..9] */
function sceneRanges(idx) {
  const out = [];
  for (let k = 0; k < idx.length; k++) {
    let j = k;
    while (j + 1 < idx.length && idx[j + 1] === idx[j] + 1) j++;
    out.push(j > k ? `${idx[k] + 1}–${idx[j] + 1}` : `${idx[k] + 1}`);
    k = j;
  }
  return out.join(", ");
}

function renderAssignments() {
  const box = $("#assignList");
  const scenes = state.project.scenes, parts = fullScript.parts, r = fullScript.result;
  const scroll = box.scrollTop;
  box.innerHTML = "";
  const kept = parts.map((p, i) => (p === null ? i : -1)).filter((i) => i >= 0);
  if (kept.length) {
    const note = document.createElement("div");
    note.className = "assign-note";
    const noScript = kept.filter((i) => !(scenes[i]?.script || "").trim());
    note.textContent = `Scene${kept.length === 1 ? "" : "s"} ${sceneRanges(kept)} ${kept.length === 1 ? "isn't" : "aren't"} in this script, so ` +
      `${kept.length === 1 ? "it stays" : "they stay"} exactly as ${kept.length === 1 ? "it is" : "they are"}.` +
      (noScript.length ? ` (Scene ${sceneRanges(noScript)} still ${noScript.length === 1 ? "has" : "have"} no narration.)` : "");
    box.appendChild(note);
  }
  parts.forEach((text, i) => {
    if (text === null) return;                          // kept scene: not shown, not changed
    if (i > 0 && parts[i - 1] !== null) {
      const b = document.createElement("div");
      b.className = "boundary";
      const kind = fullScript.boundaries[i - 1];
      const uncertain = r.mode !== "labeled" && kind !== "paragraph" && kind !== "manual";
      const label = r.mode === "labeled" && kind !== "manual" ? "scene label" : `${BOUNDARY_LABEL[kind] || "boundary"}${uncertain ? " · please check" : ""}`;
      b.innerHTML = `<button class="btn" title="Move the last sentence of scene ${i} down into scene ${i + 1}">▼ move down</button>
        <span class="label ${uncertain ? "uncertain" : ""}">${label}</span>
        <button class="btn" title="Move the first sentence of scene ${i + 1} up into scene ${i}">▲ move up</button>`;
      const [down, up] = b.querySelectorAll("button");
      down.onclick = () => nudge(i - 1, -1);
      up.onclick = () => nudge(i - 1, 1);
      box.appendChild(b);
    }
    const sc = scenes[i];
    const el = document.createElement("div");
    el.className = "assign" + (!text.trim() ? " empty" : "") + (sc ? "" : " extra");
    const name = sc ? (sc.image_name || (sc.image ? sc.image.split(/[\\/]/).pop() : "no image")) : "new scene (no image)";
    const thumb = sc && sc.image && !state.missing.has(sc.image) ? `<img src="${imgUrl(sc.image)}" alt="">` : `<div class="noimg">no<br>image</div>`;
    const tags = [];
    if (fullScript.titles[i]) tags.push(`<span class="tag">${escapeHtml(fullScript.titles[i])}</span>`);
    if (fullScript.edited.has(i)) tags.push(`<span class="tag edited">edited</span>`);
    el.innerHTML = `${thumb}<div><div class="assign-head"><span class="num">${i + 1}</span><span class="name">${escapeHtml(name)}</span>${tags.join("")}
      <span class="est">${text.trim() ? `${ScriptSplit.words(text).length} words · ~${ScriptSplit.estimateSeconds(text).toFixed(0)} s` : "empty"}</span></div>
      <textarea placeholder="(no narration for this scene)"></textarea></div>`;
    const ta = $("textarea", el);
    ta.value = text;
    ta.addEventListener("input", () => { fullScript.parts[i] = ta.value; fullScript.edited.add(i); updateWordCheck(); });
    ta.addEventListener("change", renderAssignments);
    box.appendChild(el);
  });
  box.scrollTop = scroll;
  updateWordCheck();
  const n = parts.filter((p, i) => p !== null && i < scenes.length).length, extra = Math.max(0, parts.length - scenes.length);
  $("#btnApplyScript").textContent = n && extra ? `Update ${n} scene${n === 1 ? "" : "s"} + add ${extra} new`
    : extra ? `Add ${extra} new scene${extra === 1 ? "" : "s"}` : `Apply to ${n} scene${n === 1 ? "" : "s"}`;
}

function nudge(i, dir) {
  fullScript.parts = ScriptSplit.moveBoundary(fullScript.parts, i, dir);
  fullScript.boundaries[i] = "manual";
  renderAssignments();
}

function updateWordCheck() {
  const orig = ScriptSplit.words(fullScript.result.analysis.body);
  const now = ScriptSplit.words(fullScript.parts.filter((p) => p !== null).join(" "));
  const same = orig.length === now.length && orig.every((w, k) => w === now[k]);
  $("#wordCheck").textContent = same
    ? `✓ All ${orig.length} words assigned exactly once, in the original order.`
    : `✎ Edited by hand: ${now.length} words now vs ${orig.length} in the pasted script.`;
}

$("#btnApplyScript").addEventListener("click", async () => {
  const scenes = state.project.scenes, parts = fullScript.parts.map((p) => (p === null ? null : p.trim()));
  const overwrite = scenes.filter((sc, i) => i < parts.length && parts[i] !== null && (sc.script || "").trim() && sc.script.trim() !== parts[i]).length;
  if (overwrite && !(await confirmBox("Replace existing narration?",
    `${overwrite} scene${overwrite === 1 ? " already has" : "s already have"} narration that will be replaced.\nYou can undo this right after applying.`, "Replace narration"))) return;
  const backup = { scripts: scenes.map((sc) => ({ id: sc.id, script: sc.script })), count: scenes.length };
  let changed = 0, added = 0;
  parts.forEach((p, i) => {
    if (p === null) return;                                  // not in this script: keep as is
    if (i < scenes.length) { scenes[i].script = p; separateNotes(scenes[i]); changed++; }
    else { const sc = { id: uid(), image: "", image_name: "", script: p, motion: "default" }; separateNotes(sc); scenes.push(sc); added++; }
  });
  $("#scriptModal").hidden = true;
  markDirty(); renderScenes();
  const what = [changed ? `updated ${changed} scene${changed === 1 ? "" : "s"}` : "", added ? `added ${added} new scene${added === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
  toast(`Script imported: ${what}. Click Generate narration when ready.`, "Undo", () => {
    state.project.scenes.length = backup.count;
    backup.scripts.forEach((b) => { const sc = state.project.scenes.find((s) => s.id === b.id); if (sc) sc.script = b.script; });
    markDirty(); renderScenes();
    toast("Script import undone.");
  }, 20000);
});

/* ---------------------------------------------------------------- modals & toasts */
document.querySelectorAll(".modal").forEach((m) => {
  m.addEventListener("click", (e) => { if (e.target === m || e.target.closest("[data-close]")) m.hidden = true; });
});
function showMessage(title, body, extra) {
  $("#msgTitle").textContent = title;
  $("#msgBody").textContent = body;
  const slot = $("#msgExtra");
  slot.innerHTML = "";
  if (extra) slot.appendChild(extra);
  const close = $("#msgOk");
  close.textContent = "OK";
  close.className = "btn primary";
  slot.style.order = "";
  $("#msgModal").hidden = false;
}
function confirmBox(title, body, okLabel) {
  return new Promise((resolve) => {
    const ok = document.createElement("button");
    ok.className = "btn danger-solid"; ok.textContent = okLabel;
    const modal = $("#msgModal");
    const done = (v) => { modal.removeEventListener("click", onClose); resolve(v); };
    const onClose = (e) => { if (e.target === modal || e.target.closest("[data-close]")) done(false); };
    ok.onclick = () => { modal.hidden = true; done(true); };
    showMessage(title, body, ok);
    // A confirmation is "Cancel" + the action, never an ambiguous "OK" that actually cancels.
    const cancel = $("#msgOk");
    cancel.textContent = "Cancel";
    cancel.className = "btn ghost";
    $("#msgExtra").style.order = "2";      // Cancel on the left, the action on the right
    modal.addEventListener("click", onClose);
    ok.focus();
  });
}
let toastTimer = null;
function toast(text, actionLabel, action, ms = 3500) {
  const t = $("#toast");
  t.textContent = text; t.hidden = false;
  if (actionLabel) {
    const b = document.createElement("button");
    b.className = "btn"; b.textContent = actionLabel;
    b.onclick = () => { t.hidden = true; action(); };
    t.appendChild(b);
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

/* ---------------------------------------------------------------- first-run setup */
function showSetup(problems) {
  const box = document.createElement("span");
  box.className = "row";
  const add = (label, kind) => {
    const b = document.createElement("button");
    b.className = "btn"; b.textContent = label;
    b.onclick = async () => {
      try {
        const r = await api("/api/setup/locate", { kind });
        if (r.ok) location.reload();
      } catch (e) { showMessage("That file can't be used", e.message); }
    };
    box.appendChild(b);
  };
  if (STATUS.kokoro_error) add("Locate Kokoro…", "kokoro");
  if (!STATUS.ffmpeg) add("Locate FFmpeg…", "ffmpeg");
  const help = [];
  if (STATUS.kokoro_error) help.push("Kokoro: choose kokoro-v1_0.pth (Kokoro-82M / PyTorch) or kokoro-v1.0.onnx (ONNX).");
  if (!STATUS.ffmpeg) help.push("FFmpeg: install it with  winget install Gyan.FFmpeg  then restart StoryCraft, or locate ffmpeg.exe.");
  showMessage("Setup needed", `${problems.join("\n")}\n\n${help.join("\n")}`, box);
}

/* ---------------------------------------------------------------- boot */
async function boot() {
  STATUS = await api("/api/status?refresh_voices=1");   // a page reload picks up voices made online since startup
  const h = $("#health");
  h.innerHTML = `<span class="pill ${STATUS.kokoro_error ? "bad" : "ok"}" title="${STATUS.kokoro_error || "Using your local Kokoro installation"}">${STATUS.kokoro_engine || "Kokoro"} ${STATUS.kokoro_error ? "· not ready" : `· ${STATUS.kokoro_voice_count ?? STATUS.voices.length} voices`}</span>
    ${[["cartesia", "Cartesia"], ["elevenlabs", "ElevenLabs"]].map(([k, label]) => STATUS[k]?.configured
      ? `<span class="pill ${STATUS[k].error ? "bad" : "ok"}" title="${STATUS[k].error || `${label} online voices`}">${label}${STATUS[k].error ? " · not working" : ` · ${STATUS[k].count} voices`}</span>` : "").join("")}
    <span class="pill ${STATUS.ffmpeg ? "ok" : "bad"}" title="${STATUS.ffmpeg || "FFmpeg not found"}">FFmpeg</span>`;
  const problems = [STATUS.kokoro_error, STATUS.ffmpeg ? null : "FFmpeg was not found."].filter(Boolean);
  setInterval(async () => {
    try {
      const st = await api("/api/status");
      if (st.restart_needed) {
        const b = $("#banner");
        b.hidden = false;
        b.textContent = "⟳ The app was updated. Close the black StoryCraft window and run start.bat again to use the new version (your work is autosaved).";
      }
    } catch { /* server stopped */ }
  }, 15000);
  if (problems.length) showSetup(problems);
  fillStaticOptions();
  bindSettings();
  refreshImageStatus();
  loadImageModels();
  loadSeries();
  loadArtStyle();
  refreshCacheInfo();
  let saved = null;
  // "sidequest.autosave" is the key used before the rename to StoryCraft.
  try { saved = JSON.parse(localStorage.getItem("storycraft.autosave") || localStorage.getItem("sidequest.autosave") || "null"); } catch { saved = null; }
  if (saved && saved.project && Array.isArray(saved.project.scenes)) {
    state.narration = saved.narration || {};
    // No unsaved changes: re-read the file so edits made on disk show up on a plain reload.
    if (!saved.dirty && saved.path) {
      try {
        const r = await api("/api/project/open", { path: saved.path });
        if (r.project) saved.project = r.project;
      } catch { /* file moved or unreadable — fall back to the autosaved copy */ }
    }
    loadProject(saved.project, saved.path);
    if (saved.dirty) markDirty(); else markClean();
  } else {
    loadProject(newProject(), null);
    markClean();
  }
}
boot().catch((e) => showMessage("Could not start", e.message));
