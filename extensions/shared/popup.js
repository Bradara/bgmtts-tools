import { api, getSettings, setSettings } from "./api.js";
import { units } from "./locate.js";

const $ = (id) => document.getElementById(id);
const STATE = { loading: "зареждам…", idle: "готов", speaking: "чете", paused: "пауза", error: "грешка" };
const call = (cmd, extra = {}) => api.runtime.sendMessage({ target: "controller", cmd, ...extra });

async function activeTab() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  return tab;
}

// ---- the document: the text being read, as clickable sentences ------------------------------------------
let doc = { id: -1, text: "" };
let U = [];        // units(doc.text): [{start, end, para}]
let spans = [];
let cur = -1;      // index in U of the highlighted sentence (stays after stop: the place to go on from)
let editing = false;
let dirty = false; // the text field was changed by the user
let lastState = null;
let userScroll = 0;

function buildDoc() {
  const box = $("doc");
  box.replaceChildren();
  U = units(doc.text);
  spans = [];
  let p = null;
  let para = -1;
  U.forEach((u, i) => {
    if (u.para !== para) { p = document.createElement("p"); box.append(p); para = u.para; }
    const s = document.createElement("span");
    s.className = "s";
    s.dataset.i = i;
    s.textContent = doc.text.slice(u.start, u.end);
    p.append(s);
    spans.push(s);
  });
  cur = -1;
  box.scrollTop = 0;
  updateBar();
}

function setMode(edit) {
  editing = edit || !doc.text;
  $("doc").hidden = editing;
  $("text").hidden = !editing;
  $("clear").hidden = !editing;
  $("edit").hidden = editing && !doc.text;
  $("edit").textContent = editing ? "☰ Изглед" : "✎ Текст";
  $("edit").title = editing ? "Обратно към четения текст" : "Редактирай или постави нов текст";
  updateBar();
}

function updateBar() {
  const view = !editing && U.length > 0;
  $("prev").disabled = !view || cur <= 0;
  $("next").disabled = !view || cur >= U.length - 1;
  $("where").textContent = view ? `${Math.max(cur, 0) + 1} / ${U.length}` : "";
}

/** Index of the unit that holds character `pos`. */
function unitAt(pos) {
  let lo = 0;
  let hi = U.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (U[mid].start <= pos) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function mark(i, scroll = true) {
  if (i < 0 || i >= U.length) return;
  if (cur !== i) {
    spans[cur]?.classList.remove("cur");
    spans[i].classList.add("cur");
    cur = i;
  }
  updateBar();
  if (!scroll || editing || performance.now() - userScroll < 4000) return;
  const box = $("doc");
  const s = spans[i];
  if (s.offsetTop < box.scrollTop || s.offsetTop + s.offsetHeight > box.scrollTop + box.clientHeight) {
    box.scrollTop = Math.max(0, s.offsetTop - box.clientHeight / 3);
  }
}

let syncing = null;
function syncDoc() {
  syncing = syncing || call("getDoc").then((r) => {
    if (r && r.docId !== doc.id) {
      doc = { id: r.docId, text: r.text || "" };
      buildDoc();
      if (!(editing && dirty)) { dirty = false; setMode(false); }
    }
  }).catch(() => {}).finally(() => { syncing = null; });
  return syncing;
}

/** Read the document from sentence i on. */
async function seek(i) {
  if (i < 0 || i >= U.length) return;
  userScroll = 0;
  mark(i);
  $("hint").textContent = "";
  const r = await call("speakText", { text: doc.text, from: U[i].start });
  if (!r?.ok && r?.error) $("hint").textContent = r.error;
}

$("doc").addEventListener("click", (e) => {
  const s = e.target.closest?.(".s");
  if (!s || String(getSelection()).trim()) return; // selecting text is not a click
  seek(Number(s.dataset.i));
});
$("doc").addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") { e.preventDefault(); seek(Math.max(0, cur - 1)); }
  else if (e.key === "ArrowRight") { e.preventDefault(); seek(Math.min(U.length - 1, cur + 1)); }
});
$("doc").addEventListener("wheel", () => { userScroll = performance.now(); }, { passive: true });
// Ctrl+V on the reading view: the pasted text becomes the new text ("Прочети" reads it)
$("doc").addEventListener("paste", (e) => {
  const t = e.clipboardData?.getData("text") || "";
  if (!t.trim()) return;
  e.preventDefault();
  $("text").value = t;
  dirty = true;
  setMode(true);
  $("text").focus();
  $("hint").textContent = "Нов текст — „Прочети“ (Ctrl+Enter) го чете.";
});
$("prev").onclick = () => seek(Math.max(0, cur - 1));
$("next").onclick = () => seek(cur + 1);
$("edit").onclick = () => {
  if (editing) { dirty = false; setMode(false); return; }
  $("text").value = doc.text;
  dirty = false;
  setMode(true);
  $("text").focus();
};
$("clear").onclick = () => { $("text").value = ""; dirty = true; $("text").focus(); };
$("text").addEventListener("input", () => { dirty = true; });

// ---- state from the player ----------------------------------------------------------------------------------
function render(st) {
  if (!st) return;
  lastState = st;
  $("state").textContent = STATE[st.state] || st.state;
  $("state").className = `state ${st.state}`;
  const active = st.state === "speaking" || st.state === "paused";
  $("pause").disabled = !active;
  $("stop").disabled = !active && st.state !== "loading";
  $("pause").textContent = st.state === "paused" ? "Продължи" : "Пауза";
  $("sentence").hidden = !st.sentence;
  $("sentence").textContent = st.sentence || "";
  if (st.state === "error" && st.error) $("hint").textContent = st.error;
  if (st.state !== "loading") $("progress").hidden = true;
  const at = () => { if (st.pos != null && U.length) mark(unitAt(st.pos)); };
  if (st.docId != null && st.docId !== doc.id) syncDoc().then(at); else at();
}

api.runtime.onMessage.addListener((m) => {
  if (m?.target !== "event") return;
  if (m.type === "state") render(m);
  else if (m.type === "status") {
    $("progress").hidden = m.frac >= 1;
    $("progress").firstElementChild.style.width = `${Math.round(m.frac * 100)}%`;
    $("hint").textContent = m.text;
  } else if (m.type === "utt" && m.event === "error") $("hint").textContent = m.message;
  else if (m.type === "models") onModels(m);
});

// ---- stress model ("речник"): choose, download with progress, delete ------------------------------------
const MODEL = { small: "малък", base: "среден", large: "голям" };
const MODEL_THE = { small: "малкия", base: "средния", large: "големия" };
const MB = (b) => (b / 1e6).toFixed(b < 1e8 ? 1 : 0);
let models = { installed: { small: true }, active: null, download: null };

function renderModels() {
  const sel = $("stress").value;
  const d = models.download;
  const inst = !!models.installed?.[sel];
  $("stressv").textContent = models.active ? `в употреба: ${MODEL[models.active] || models.active}` : "";
  $("modelGet").hidden = !!d || inst || sel === "small";
  $("modelCancel").hidden = !d;
  $("modelDel").hidden = !!d || !inst || sel === "small";
  $("modelBar").hidden = !d;
  if (d) {
    const frac = d.total ? d.loaded / d.total : 0;
    $("modelBar").firstElementChild.style.width = `${Math.round(frac * 100)}%`;
    $("modelText").textContent = d.phase === "verify" ? `Проверявам ${MODEL_THE[d.name]} речник…`
      : `Свалям ${MODEL_THE[d.name]} речник: ${MB(d.loaded)} от ${MB(d.total)} MB (${Math.round(frac * 100)}%)`;
  } else if (sel === "small") $("modelText").textContent = "Вграден, работи веднага.";
  else if (inst) $("modelText").textContent = models.active === sel ? "Изтеглен и зареден." : "Изтеглен — зарежда се при следващото четене.";
  else $("modelText").textContent = "Не е изтеглен (от huggingface.co). Дотогава се ползва малкият.";
}

function onModels(m) {
  models = { ...models, ...m, installed: m.installed ?? models.installed };
  if ("download" in m) models.download = m.download;
  if (m.error) $("hint").textContent = `Речникът не се изтегли: ${m.error}`;
  if (m.done) {
    $("hint").textContent = "Речникът е изтеглен.";
    if ($("stress").value === m.done) call("preload").then(render).catch(() => {});
  }
  renderModels();
}

$("stress").onchange = async () => {
  await setSettings({ stressModel: $("stress").value });
  renderModels();
  if (models.installed?.[$("stress").value]) call("preload").then(render).catch(() => {});
};
$("modelGet").onclick = async () => {
  const r = await call("downloadModel", { name: $("stress").value });
  if (r && r.ok === false) $("hint").textContent = r.error === "busy" ? "Вече се сваля друг речник." : r.error;
};
$("modelCancel").onclick = () => call("cancelDownload");
$("modelDel").onclick = () => call("removeModel", { name: $("stress").value });

async function speak() {
  $("hint").textContent = "";
  if (editing) {
    const text = $("text").value.trim();
    if (text) {
      const r = await call("speakText", { text });
      if (!r?.ok && r?.error) { $("hint").textContent = r.error; return; }
      dirty = false;
      await syncDoc();
      setMode(false);
      return;
    }
  } else if (lastState?.state === "paused") return void call("resume");
  const r = await call("readTab", { tab: await activeTab(), mode: "selection" });
  if (r?.ok) return;
  // nothing selected in the page: go on with the text shown here
  if (!editing && U.length) return void seek(Math.max(cur, 0));
  if (r?.error) $("hint").textContent = r.error === "empty" ? "Няма избран текст." : r.error;
}

$("speak").onclick = speak;
$("page").onclick = async () => {
  $("hint").textContent = "";
  const r = await call("readTab", { tab: await activeTab(), mode: "page" });
  if (!r?.ok && r?.error) $("hint").textContent = r.error === "empty" ? "Страницата няма текст." : r.error;
};
$("pause").onclick = async () => call((await call("getState"))?.state === "paused" ? "resume" : "pause");
$("stop").onclick = () => call("stop");
$("text").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) speak(); });

// ---- settings ---------------------------------------------------------------------------------------------
const s = await getSettings();
$("voice").value = s.voice;
$("speed").value = s.speed;
$("volume").value = s.volume;
$("font").value = s.fontSize;
$("stress").value = s.stressModel;
const showValues = () => {
  $("speedv").textContent = Number($("speed").value).toFixed(2);
  $("volumev").textContent = `${Math.round($("volume").value * 100)}%`;
  $("fontv").textContent = `${$("font").value} px`;
  document.documentElement.style.setProperty("--fs", `${$("font").value}px`);
};
showValues();
const setFont = (px) => {
  $("font").value = Math.min(28, Math.max(10, px));
  showValues();
  setSettings({ fontSize: Number($("font").value) });
  if (cur >= 0) mark(cur);
};
$("voice").onchange = () => setSettings({ voice: $("voice").value });
$("speed").oninput = () => { showValues(); setSettings({ speed: Number($("speed").value) }); };
$("volume").oninput = () => { showValues(); setSettings({ volume: Number($("volume").value) }); };
$("font").oninput = () => setFont(Number($("font").value));
$("smaller").onclick = () => setFont(Number($("font").value) - 1);
$("bigger").onclick = () => setFont(Number($("font").value) + 1);

const commands = await api.commands.getAll().catch(() => []);
const key = (name) => commands.find((c) => c.name === name)?.shortcut;
if (key("read-selection")) $("hint").textContent = `${key("read-selection")} — чете избрания текст`;

setMode(true);
await syncDoc();
render(await call("getState"));
call("preload").then(render).then(() => call("models")).then((m) => m && onModels(m)).catch(() => {});
call("models").then((m) => m && onModels(m)).catch(() => {});

// hook for automated checks (scripts/extension_check.mjs)
globalThis.__bgm = {
  call, speak: (text) => call("speakText", { text }), seek,
  view: () => ({ editing, cur, units: U.length, docId: doc.id }),
};
