// BGMTTS audiobook studio (page). Talks to scripts/studio.mjs.
const $ = (s) => document.querySelector(s);
const LABEL = { woman: "Симона", man: "Симеон", woman2: "Симона 2", man2: "Симеон 2", woman3: "Симона 3" };
const KEYS = ["woman", "man", "woman2", "man2", "woman3"]; // keys 1–5

const state = {
  name: "", options: { narrator: "man", dialogue: ["woman"], oneFile: false, chapters: "" },
  chapters: [], // [{title, heading, lines, paragraphs: [[{voice, text}]], rendered: hash | null}]
  files: {},    // chapter index -> audio file name
};
let voices = KEYS;
let sel = null;          // {c, p, s} selected part
let picked = null;       // {c, p, s, start, end} text marked with the mouse inside one part
const undo = [];
let job = null;          // {pending: Map(chapter -> hash)} while recording
let lineStarts = [];

// ---- small helpers -------------------------------------------------------------------------------------------------
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const clone = (x) => structuredClone(x);
const clock = (s) => `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}:` : ""}${String(Math.floor(s / 60) % 60).padStart(Math.floor(s / 3600) ? 2 : 1, "0")}:${String(Math.round(s) % 60).padStart(2, "0")}`;
async function api(path, data) {
  const r = await fetch(path, data === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `${r.status}`);
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.blob();
}
function status(text, err = false) {
  $("#status").textContent = text;
  $("#status").classList.toggle("err", err);
}
function hashOf(c) {
  const s = JSON.stringify([c.paragraphs, $("#speed").value, $("#format").value]);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
function decode(buf) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { return new TextDecoder("windows-1251").decode(buf); }
}

// ---- controls --------------------------------------------------------------------------------------------------------
function buildControls() {
  $("#narrator").innerHTML = voices.map((v) => `<option value="${v}">${LABEL[v] ?? v}</option>`).join("");
  $("#narrator").value = state.options.narrator;
  $("#dialogue").innerHTML = voices.map((v) =>
    `<span class="chip c-${v}${state.options.dialogue.includes(v) ? " on" : ""}" data-v="${v}">${LABEL[v] ?? v}</span>`).join("");
  $("#oneFile").checked = !!state.options.oneFile;
  $("#chapterRe").value = state.options.chapters ?? "";
  const chips = (attr) => voices.map((v, k) => `<span class="chip c-${v} on" ${attr}="${v}" title="${k + 1}">${LABEL[v] ?? v}</span>`).join("");
  $("#popVoices").innerHTML = chips("data-v");
  $("#popPara").innerHTML = chips("data-pv");
}
$("#dialogue").addEventListener("click", (e) => {
  const v = e.target.closest(".chip")?.dataset.v;
  if (!v) return;
  const d = state.options.dialogue;
  const i = d.indexOf(v);
  if (i >= 0 && d.length > 1) d.splice(i, 1); else if (i < 0) d.push(v);
  buildControls();
});
$("#narrator").addEventListener("change", () => { state.options.narrator = $("#narrator").value; });
$("#oneFile").addEventListener("change", () => { state.options.oneFile = $("#oneFile").checked; });
$("#chapterRe").addEventListener("change", () => { state.options.chapters = $("#chapterRe").value.trim(); });
$("#name").addEventListener("change", () => { state.name = $("#name").value.trim(); scheduleSave(); });
$("#speed").addEventListener("change", () => { renderStates(); scheduleSave(); });
$("#format").addEventListener("change", () => { renderStates(); scheduleSave(); });

// ---- loading a book -----------------------------------------------------------------------------------------------------
async function loadFile(file) {
  const text = decode(await file.arrayBuffer());
  $("#source").value = text;
  state.name = file.name.replace(/\.txt$/i, "").replace(/\.tagged$/i, "");
  $("#name").value = state.name;
  state.chapters = [];
  state.files = {};
  renderView();
  status(`${file.name}: ${text.length.toLocaleString("bg")} знака`);
  await recognize(true);
}
$("#file").addEventListener("change", (e) => e.target.files[0] && loadFile(e.target.files[0]));
const src = $("#source");
src.addEventListener("dragover", (e) => { e.preventDefault(); src.classList.add("drop"); });
src.addEventListener("dragleave", () => src.classList.remove("drop"));
src.addEventListener("drop", (e) => {
  e.preventDefault();
  src.classList.remove("drop");
  if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
});

async function recognize(fresh = false) {
  const text = src.value;
  if (!text.trim()) return status("Няма текст.", true);
  const edited = !fresh && undo.length > 0;
  if (edited && !confirm("Ръчните поправки ще се изгубят. Да маркирам текста наново?")) return;
  if (!state.name) { state.name = text.trim().split("\n")[0].slice(0, 40).trim() || "книга"; $("#name").value = state.name; }
  status("Разпознавам…");
  const r = await api("/api/parse", { text, mode: "auto", ...state.options });
  state.chapters = r.chapters.map((c) => ({ ...c, rendered: null }));
  undo.length = 0;
  computeLines();
  state.files = await api(`/api/files?name=${encodeURIComponent(state.name)}&count=${state.chapters.length}`).catch(() => ({}));
  renderView();
  const paras = state.chapters.reduce((a, c) => a + c.paragraphs.length, 0);
  status(`${state.chapters.length} глави, ${paras.toLocaleString("bg")} абзаца${r.tagged ? " (текстът вече има тагове)" : ""}`);
  scheduleSave();
}
$("#recognize").addEventListener("click", () => recognize().catch((e) => status(e.message, true)));

function computeLines() {
  lineStarts = [0];
  const t = src.value;
  for (let i = t.indexOf("\n"); i >= 0; i = t.indexOf("\n", i + 1)) lineStarts.push(i + 1);
}

// ---- the view: chapters, paragraphs, parts ------------------------------------------------------------------------------
function paraHTML(c, p) {
  const ch = state.chapters[c];
  const parts = ch.paragraphs[p];
  const nar = state.options.narrator;
  const segs = parts.map((s, k) =>
    `<span class="seg v-${s.voice}${s.voice === nar ? " narr" : ""}" data-s="${k}" title="${LABEL[s.voice] ?? s.voice}">${esc(s.text)}</span>`).join(" ");
  const cls = `para${p === 0 && ch.heading ? " heading" : ""}${sel && sel.c === c && sel.p === p ? " sel" : ""}`;
  return `<div class="${cls}" data-c="${c}" data-p="${p}"><button class="play" title="Чуй абзаца">▶</button>${segs}</div>`;
}
function chapterHTML(c) {
  const ch = state.chapters[c];
  const title = ch.title || state.name || "Книгата";
  return `<div class="chapter" data-c="${c}"><h2><input type="checkbox" class="pick" title="За „Запиши избраните“">` +
    `<span class="title">${c + 1}. ${esc(title)}</span><span class="state"></span><span class="bar" hidden><i></i></span>` +
    `<span class="grow"></span><audio controls preload="none" hidden></audio></h2>` +
    ch.paragraphs.map((_, p) => paraHTML(c, p)).join("") + `</div>`;
}
function renderView() {
  const v = $("#view");
  if (!state.chapters.length) {
    v.innerHTML = `<p class="empty muted">Отвори книга и натисни „Разпознай →“.</p>`;
  } else v.innerHTML = state.chapters.map((_, c) => chapterHTML(c)).join("");
  renderStates();
  renderLegend();
  $("#renderAll").disabled = $("#renderSel").disabled = !state.chapters.length || !!job;
}
function rerenderPara(c, p) {
  const el = $(`.para[data-c="${c}"][data-p="${p}"]`);
  if (el) el.outerHTML = paraHTML(c, p);
}
function chapterState(c) {
  const ch = state.chapters[c];
  const file = state.files[c];
  if (job?.pending.has(c)) return ["чака запис", ""];
  if (!file) return ["не е записана", ""];
  if (ch.rendered && ch.rendered !== hashOf(ch)) return ["променена след записа", "changed"];
  return [`записана · ${file}`, "done"];
}
function renderStates() {
  for (const el of document.querySelectorAll(".chapter")) {
    const c = Number(el.dataset.c);
    const [text, cls] = chapterState(c);
    const st = el.querySelector(".state");
    st.textContent = text;
    st.className = `state ${cls}`;
    const audio = el.querySelector("audio");
    const file = state.files[c];
    const url = file ? `/files/${encodeURIComponent(state.name)}/${encodeURIComponent(file)}` : "";
    if (file && !audio.dataset.src?.startsWith(url)) { audio.dataset.src = `${url}?t=${Date.now()}`; audio.src = audio.dataset.src; }
    audio.hidden = !file;
  }
}
function renderLegend() {
  const count = Object.fromEntries(voices.map((v) => [v, 0]));
  for (const ch of state.chapters) for (const p of ch.paragraphs) for (const s of p) count[s.voice] = (count[s.voice] ?? 0) + s.text.length;
  const used = voices.filter((v) => count[v]);
  $("#legend").innerHTML = used.map((v) =>
    `<span class="chip c-${v} on">${LABEL[v] ?? v}<span class="n">${count[v] >= 1000 ? `${Math.round(count[v] / 1000)}k` : count[v]} зн.</span></span>` +
    `<select data-from="${v}" title="Смени гласа навсякъде"><option value="">смени с…</option>` +
    voices.filter((x) => x !== v).map((x) => `<option value="${x}">${LABEL[x] ?? x}</option>`).join("") + `</select>`).join(" ");
}
$("#legend").addEventListener("change", (e) => {
  const from = e.target.dataset.from;
  const to = e.target.value;
  if (!from || !to) return;
  pushUndo({ all: clone(state.chapters.map((c) => c.paragraphs)) });
  for (const ch of state.chapters) ch.paragraphs = ch.paragraphs.map((p) => normalize(p.map((s) => (s.voice === from ? { ...s, voice: to } : s))));
  if (state.options.narrator === from) { state.options.narrator = to; buildControls(); }
  renderView();
  scheduleSave();
});

// ---- selecting, the menu, keys -----------------------------------------------------------------------------------------
const view = $("#view");
const pop = $("#pop");
function select(c, p, s) {
  document.querySelector(".para.sel")?.classList.remove("sel");
  document.querySelector(".seg.cur")?.classList.remove("cur");
  sel = { c, p, s };
  const para = $(`.para[data-c="${c}"][data-p="${p}"]`);
  para?.classList.add("sel");
  para?.querySelector(`.seg[data-s="${s}"]`)?.classList.add("cur");
}
function openPop(target) {
  const r = target.getBoundingClientRect();
  pop.hidden = false;
  pop.querySelector('[data-act="split"]').hidden = !picked;
  pop.querySelector('[data-act="merge"]').disabled = sel.s === 0;
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  pop.style.top = `${r.bottom + 6 + h > innerHeight ? r.top - h - 6 : r.bottom + 6}px`;
}
const closePop = () => { pop.hidden = true; };

view.addEventListener("mouseup", (e) => {
  const seg = e.target.closest(".seg");
  const para = e.target.closest(".para");
  if (!para || e.target.closest(".play") || seg?.isContentEditable) return;
  const c = Number(para.dataset.c);
  const p = Number(para.dataset.p);
  picked = null;
  const ws = getSelection();
  if (seg && ws.rangeCount && !ws.isCollapsed) {
    const r = ws.getRangeAt(0);
    if (seg.contains(r.startContainer) && seg.contains(r.endContainer) && r.startContainer === r.endContainer) {
      picked = { c, p, s: Number(seg.dataset.s), start: r.startOffset, end: r.endOffset };
    }
  }
  if (seg) { select(c, p, Number(seg.dataset.s)); openPop(seg); } else { select(c, p, 0); closePop(); }
  showSource(c, p);
});
view.addEventListener("click", (e) => {
  const play = e.target.closest(".play");
  if (play) { const para = play.closest(".para"); playPara(Number(para.dataset.c), Number(para.dataset.p), play); }
});
document.addEventListener("mousedown", (e) => { if (!pop.contains(e.target) && !e.target.closest(".seg")) closePop(); });
view.addEventListener("scroll", closePop);

pop.addEventListener("click", (e) => {
  if (!sel) return;
  const v = e.target.closest("[data-v]")?.dataset.v;
  const pv = e.target.closest("[data-pv]")?.dataset.pv;
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (v) setVoice(sel, v);
  else if (pv) setSpeech(sel, pv);
  else if (act === "merge") merge(sel);
  else if (act === "split") splitPicked();
  else if (act === "edit") editPart(sel);
  else if (act === "play") playPara(sel.c, sel.p, $(`.para[data-c="${sel.c}"][data-p="${sel.p}"] .play`));
  else return;
  if (act !== "play") closePop();
});

document.addEventListener("keydown", (e) => {
  const t = e.target;
  if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); doUndo(); return; }
  if (e.key === "Escape") { closePop(); return; }
  if (!sel || e.ctrlKey || e.metaKey || e.altKey) return;
  const n = /^Digit([1-5])$/.exec(e.code);
  if (n) {
    e.preventDefault();
    const v = KEYS[Number(n[1]) - 1];
    if (e.shiftKey) setSpeech(sel, v); else setVoice(sel, v);
    closePop();
  } else if (e.code === "KeyM") { merge(sel); closePop(); }
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); moveSel(e.key === "ArrowDown" ? 1 : -1); }
  else if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); stepPart(e.key === "ArrowRight" ? 1 : -1); }
  else if (e.key === " ") { e.preventDefault(); playPara(sel.c, sel.p, $(`.para[data-c="${sel.c}"][data-p="${sel.p}"] .play`)); }
});
function moveSel(d) {
  let { c, p } = sel;
  p += d;
  while (c >= 0 && c < state.chapters.length && (p < 0 || p >= state.chapters[c].paragraphs.length)) {
    c += d;
    if (c < 0 || c >= state.chapters.length) return;
    p = d > 0 ? 0 : state.chapters[c].paragraphs.length - 1;
  }
  select(c, p, 0);
  $(`.para[data-c="${c}"][data-p="${p}"]`)?.scrollIntoView({ block: "nearest" });
  showSource(c, p);
}
function stepPart(d) {
  const n = state.chapters[sel.c].paragraphs[sel.p].length;
  select(sel.c, sel.p, Math.max(0, Math.min(n - 1, sel.s + d)));
}

/** the paragraph's place in the text on the left */
function showSource(c, p) {
  const line = state.chapters[c]?.lines?.[p];
  if (line === undefined || line >= lineStarts.length) return;
  const mirror = document.createElement("div");
  const cs = getComputedStyle(src);
  Object.assign(mirror.style, { position: "absolute", visibility: "hidden", whiteSpace: "pre-wrap", wordWrap: "break-word",
    width: `${src.clientWidth}px`, font: cs.font, padding: cs.padding, lineHeight: cs.lineHeight });
  mirror.textContent = src.value.slice(0, lineStarts[line]);
  const mark = document.createElement("span");
  mark.textContent = "|";
  mirror.append(mark);
  document.body.append(mirror);
  const top = mark.offsetTop;
  mirror.remove();
  src.scrollTop = Math.max(0, top - src.clientHeight / 3);
  src.setSelectionRange(lineStarts[line], (lineStarts[line + 1] ?? src.value.length + 1) - 1);
}

// ---- corrections ----------------------------------------------------------------------------------------------------------
/** next parts with the same voice become one; empty parts go */
function normalize(parts) {
  const out = [];
  for (const s of parts) {
    const text = s.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (out.length && out[out.length - 1].voice === s.voice) out[out.length - 1].text += ` ${text}`;
    else out.push({ voice: s.voice, text });
  }
  return out;
}
function pushUndo(entry) {
  undo.push(entry);
  if (undo.length > 300) undo.shift();
}
function change(c, p, fn, keepSel = true) {
  const ch = state.chapters[c];
  pushUndo({ c, p, prev: clone(ch.paragraphs[p]) });
  const res = fn(clone(ch.paragraphs[p]));
  ch.paragraphs[p] = normalize(res.parts ?? res);
  rerenderPara(c, p);
  if (keepSel) select(c, p, Math.min(res.s ?? sel?.s ?? 0, ch.paragraphs[p].length - 1));
  renderStates();
  renderLegend();
  scheduleSave();
}
function doUndo() {
  const u = undo.pop();
  if (!u) return status("Няма какво да се върне.");
  if (u.all) {
    u.all.forEach((ps, c) => { state.chapters[c].paragraphs = ps; });
    renderView();
  } else {
    state.chapters[u.c].paragraphs[u.p] = u.prev;
    rerenderPara(u.c, u.p);
    select(u.c, u.p, 0);
    renderStates();
    renderLegend();
  }
  scheduleSave();
}
const setVoice = ({ c, p, s }, v) => change(c, p, (parts) => { parts[s].voice = v; return parts; });
/** all speech parts in the paragraph (those not in the narrator's voice) */
const setSpeech = ({ c, p, s }, v) => change(c, p, (parts) => {
  const nar = state.options.narrator;
  if (!parts.some((x) => x.voice !== nar)) parts[s].voice = v;
  for (const x of parts) if (x.voice !== nar) x.voice = v;
  return parts;
});
/** join the part with the one before it (in that one's voice): a dash that was taken for the author's words */
const merge = ({ c, p, s }) => {
  if (s === 0) return;
  change(c, p, (parts) => {
    parts[s - 1].text += ` — ${parts[s].text}`;
    parts.splice(s, 1);
    return { parts, s: s - 1 };
  });
};
/** the text marked inside a part becomes its own part in the other voice (narrator <-> speech) */
function splitPicked() {
  if (!picked) return;
  const { c, p, s, start, end } = picked;
  picked = null;
  change(c, p, (parts) => {
    const x = parts[s];
    const nar = state.options.narrator;
    const other = x.voice !== nar ? nar : (parts.find((y) => y.voice !== nar)?.voice ?? state.options.dialogue[0]);
    const strip = (t) => t.replace(/^[\s—–-]+|[\s—–-]+$/g, "");
    const pieces = [{ voice: x.voice, text: strip(x.text.slice(0, start)) }, { voice: other, text: strip(x.text.slice(start, end)) },
      { voice: x.voice, text: strip(x.text.slice(end)) }];
    parts.splice(s, 1, ...pieces);
    return { parts, s: pieces[0].text ? s + 1 : s };
  });
}
function editPart({ c, p, s }) {
  const el = $(`.para[data-c="${c}"][data-p="${p}"] .seg[data-s="${s}"]`);
  if (!el) return;
  const before = el.textContent;
  el.contentEditable = "true";
  el.focus();
  getSelection().selectAllChildren(el);
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    el.contentEditable = "false";
    const text = el.textContent;
    if (save && text !== before) change(c, p, (parts) => { parts[s].text = text; return parts; });
    else el.textContent = before;
  };
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    if (e.key === "Escape") { e.preventDefault(); finish(false); }
    e.stopPropagation();
  });
  el.addEventListener("blur", () => finish(true), { once: true });
}

// ---- listening to a paragraph -----------------------------------------------------------------------------------------------
const player = $("#player");
let playing = null;
async function playPara(c, p, btn) {
  if (playing === btn) { player.pause(); btn.textContent = "▶"; playing = null; return; }
  if (playing) playing.textContent = "▶";
  player.pause();
  playing = btn;
  btn.textContent = "…";
  btn.classList.add("busy");
  try {
    const wav = await api("/api/preview", { parts: state.chapters[c].paragraphs[p], speed: Number($("#speed").value) });
    if (playing !== btn) return;
    if (player.src) URL.revokeObjectURL(player.src);
    player.src = URL.createObjectURL(wav);
    await player.play();
    btn.textContent = "■";
    player.onended = () => { btn.textContent = "▶"; btn.classList.remove("busy"); if (playing === btn) playing = null; };
  } catch (e) {
    status(`Прослушване: ${e.message}`, true);
    btn.textContent = "▶";
    btn.classList.remove("busy");
    playing = null;
  }
}

// ---- saving and projects ----------------------------------------------------------------------------------------------------
let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save().catch((e) => status(`Запис на проекта: ${e.message}`, true)), 1200);
}
async function save() {
  clearTimeout(saveTimer);
  if (!state.chapters.length) return;
  state.name = $("#name").value.trim() || state.name;
  if (!state.name) throw new Error("няма име");
  const r = await api("/api/save", { name: state.name, source: src.value, options: state.options, chapters: state.chapters,
    speed: $("#speed").value, format: $("#format").value });
  state.name = r.name;
  $("#name").value = r.name;
  $("#saved").textContent = `запазено ${new Date().toLocaleTimeString("bg", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
  if (r.warning) status(r.warning, true);
  return r;
}
async function listProjects() {
  const list = await api("/api/projects").catch(() => []);
  $("#projects").innerHTML = `<option value="">Проекти…</option>` + list.map((p) => `<option>${esc(p.name)}</option>`).join("");
}
$("#projects").addEventListener("focus", listProjects);
$("#projects").addEventListener("change", async (e) => {
  const name = e.target.value;
  e.target.value = "";
  if (!name) return;
  try {
    const p = await api(`/api/project?name=${encodeURIComponent(name)}`);
    state.name = p.name;
    state.options = { ...state.options, ...p.options };
    state.chapters = p.chapters;
    state.files = p.files ?? {};
    $("#name").value = p.name;
    src.value = p.source ?? "";
    if (p.speed) $("#speed").value = p.speed;
    if (p.format) $("#format").value = p.format;
    undo.length = 0;
    computeLines();
    buildControls();
    renderView();
    status(`Проект „${p.name}“: ${p.chapters.length} глави`);
  } catch (err) { status(err.message, true); }
});

// ---- recording -----------------------------------------------------------------------------------------------------------------
async function record(only) {
  if (!only.length) return status("Няма избрани глави.", true);
  try {
    await save();
    job = { pending: new Map(only.map((c) => [c, hashOf(state.chapters[c])])) };
    renderView();
    await api("/api/render", { name: state.name, only, speed: Number($("#speed").value), format: $("#format").value,
      chapters: state.options.chapters, oneFile: state.options.oneFile });
    $("#cancel").hidden = false;
    status(`Записвам ${only.length} глави…`);
  } catch (e) {
    job = null;
    renderView();
    status(e.message, true);
  }
}
$("#renderAll").addEventListener("click", () => record(state.chapters.map((_, c) => c)));
$("#renderSel").addEventListener("click", () =>
  record([...document.querySelectorAll(".chapter .pick:checked")].map((x) => Number(x.closest(".chapter").dataset.c))));
$("#cancel").addEventListener("click", () => api("/api/cancel", {}));

function bar(c, frac) {
  const el = $(`.chapter[data-c="${c}"] .bar`);
  if (!el) return;
  el.hidden = frac === null;
  if (frac !== null) el.firstElementChild.style.width = `${(frac * 100).toFixed(1)}%`;
}
function onEvent(m) {
  if (m.name && m.name !== state.name) return;
  if (m.event === "progress") {
    bar(m.chapter, m.chars / m.of);
    const st = $(`.chapter[data-c="${m.chapter}"] .state`);
    if (st) st.textContent = `записва се… ${Math.round(m.chars / m.of * 100)}%`;
  } else if (m.event === "chapter") {
    state.files[m.chapter] = m.file;
    if (job?.pending.has(m.chapter)) {
      state.chapters[m.chapter].rendered = job.pending.get(m.chapter);
      job.pending.delete(m.chapter);
    }
    bar(m.chapter, null);
    renderStates();
  } else if (m.event === "failed") {
    job?.pending.delete(m.chapter);
    bar(m.chapter, null);
    renderStates();
    status(`Глава ${m.chapter + 1} не се записа (код ${m.code}).`, true);
  } else if (m.event === "log") {
    console.log(m.text);
    if (/error|грешка/i.test(m.text)) status(m.text, true);
  } else if (m.event === "done") {
    status(`Готово: ${clock(m.seconds)} звук за ${clock(m.elapsed)}${m.failed ? `, ${m.failed} глави с грешка` : ""}.`, !!m.failed);
  } else if (m.event === "exit") {
    if (m.cancelled) status("Записът е спрян.");
    else if (m.code) status(`Записът спря с грешка (код ${m.code}) — виж конзолата на сървъра.`, true);
    job = null;
    $("#cancel").hidden = true;
    document.querySelectorAll(".bar").forEach((b) => { b.hidden = true; });
    renderView();
    scheduleSave();
  }
}

// ---- start ------------------------------------------------------------------------------------------------------------------------
const info = await api("/api/info").catch(() => null);
if (info) {
  voices = info.voices;
  if (!info.ffmpeg) { $("#format").value = "wav"; $("#format").querySelector('[value="mp3"]').disabled = true; }
  status(`Проектите се пазят в ${info.out}`);
} else status("Сървърът не отговаря: пусни node scripts/studio.mjs", true);
buildControls();
renderView();
listProjects();
new EventSource("/api/events").onmessage = (e) => onEvent(JSON.parse(e.data));
addEventListener("beforeunload", () => { if (saveTimer) save(); });
