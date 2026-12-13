// bgmtts engine — Bulgarian text-to-speech that runs in the browser (onnxruntime-web) and in Node (onnxruntime-node).
//
// Derived from the bgmtts2 demo by monydochev (https://huggingface.co/spaces/monydochev/bgmtts2-demo, js/worker.js),
// rewritten as a plain API without postMessage, caching or UI. License: MIT (bgmtts: Copyright (c) 2026 Mony Dochev).
//
//   const tts = await BgmTTS.create({ ort, load: urlLoader(new URL("../assets/", import.meta.url)) });
//   for await (const chunk of tts.synth("[жена] Здравейте! [мъж] Добър ден.", { speed: 1.0 })) play(chunk.pcm);
//
// The pipeline: voice tags -> stress (ONNX model; fixed stress only for number/month/unit words) -> sentences -> IPA
// -> text.onnx (durations) -> decoder.onnx (24 kHz float32 audio) -> de-esser -> gain per voice -> trim the model's
// silence and add a pause by the end mark -> above speed 1.2: made at 1.0 and time-stretched with the pitch kept (WSOLA).
// Since bgmtts2 0.3.0 the model itself is silent in pauses, so gatePauses() is no longer applied (upstream gate: false).

import { Lexicon } from "./upstream/g2p/lexicon.js";
import { createG2P, parseEnLex } from "./upstream/g2p/text.js";
import { aloneText } from "./upstream/g2p/normalize.js";
import { createStress } from "./upstream/stress.js";

export const SAMPLE_RATE = 24000;

/** File names the loader is asked for (build/assets/ layout, see scripts/build_assets.py). */
export const ASSET_FILES = {
  text: "text.fp16.onnx",
  decoder: "decoder.mix.onnx",
  stress: "stress_small.onnx",
  voices: "voices.json",
  symbols: "symbols.json",
  vocab: "vocab.txt",
  numStress: "num_stress.json",
  acronyms: "acronyms.json",
  en: "en_bg.tsv.gz",
};

/** Above this speed the sentence is made at 1.0 and sped up by WSOLA (pitch kept), as upstream. */
export const STRETCH_ABOVE = 1.2;

/** The model's voices in the order of its voice input; display names Симона, Симеон, Симона 2, Симеон 2, Симона 3. */
export const VOICES = ["woman", "man", "woman2", "man2", "woman3"];
const VOICE_ALIASES = {
  woman: ["woman", "жена", "женски", "симона", "female", "f", ""],
  man: ["man", "мъж", "мъжки", "симеон", "male", "m"],
  woman2: ["woman2", "жена2", "симона2", "female2", "f2"],
  man2: ["man2", "мъж2", "симеон2", "male2", "m2"],
  woman3: ["woman3", "жена3", "симона3", "female3", "f3"],
};
const VOICE_TAG = /\[\s*(мъжки|мъж\s?2|мъж|man\s?2|man|симеон\s?2|симеон|женски|жена\s?[23]|жена|woman\s?[23]|woman|симона\s?[23]|симона)\s*\]/giu;
const END_PAUSE = { ".": 0.65, "?": 0.8, "!": 0.8, "…": 1.05, ",": 0.25, ";": 0.35, ":": 0.35 };
/** The voices speak at different levels: a gain per voice brings each to about -19 LUFS (upstream GAIN, dB). */
const GAIN = [5.1, 2.5, -0.1, 2.0, -0.2].map((g) => 10 ** (g / 20));

/** "woman" | "жена" | "симона" ... -> "woman"; "man" | "мъж" | "симеон" -> "man"; "жена2" | "симона 2" -> "woman2";
 *  "мъж2" | "симеон 2" -> "man2"; "жена3" | "симона 3" -> "woman3". */
export function voiceName(name) {
  const n = String(name ?? "woman").trim().toLowerCase().replace(/\s+/g, "");
  for (const [v, names] of Object.entries(VOICE_ALIASES)) if (names.includes(n)) return v;
  throw new Error(`unknown voice '${name}': use woman / жена / симона, man / мъж / симеон, woman2 / жена2 / симона2 ` +
    `man2 / мъж2 / симеон2 or woman3 / жена3 / симона3`);
}

/** Split on [жена] / [мъж] / [жена2] / [мъж2] / [жена3] tags: [{voice, text}], empty parts dropped. */
export function splitVoices(text, voice = "woman") {
  const out = [];
  let v = voiceName(voice);
  let last = 0;
  const push = (s) => { if (s.trim()) out.push({ voice: v, text: s.trim() }); };
  for (const m of text.matchAll(VOICE_TAG)) {
    push(text.slice(last, m.index));
    v = voiceName(m[1]);
    last = m.index + m[0].length;
  }
  push(text.slice(last));
  return out;
}

/** Sentences of at least 20 characters (short ones are joined with the next), as in the upstream code. */
export function splitSentences(text) {
  const parts = text.replace(/\s+/g, " ").trim().match(/[^.!?…]+[.!?…]*["»“”]?\s*/g) || [];
  const out = [];
  let cur = "";
  for (const p of parts) {
    cur = (cur + " " + p).trim();
    if (cur.length >= 20) { out.push(cur); cur = ""; }
  }
  if (cur) out.push(cur);
  return out;
}

/** Raw text -> blocks for the stress model: every non-empty line, cut at sentence ends into pieces of at most
 *  ~`max` characters (a single longer sentence stays whole). A sentence end is .!?… followed by a space. */
export function splitBlocks(text, max = 300) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = (line.match(/.*?(?:[.!?…]+["»“”)]?(?=\s|$)|$)\s*/gsu) || []).filter((p) => p.trim());
    let cur = "";
    for (const p of parts) {
      if (cur && cur.length + p.length > max) { out.push(cur.trim()); cur = ""; }
      cur += p;
    }
    if (cur.trim()) out.push(cur.trim());
  }
  return out;
}

/** Cap the length of one synthesized piece: longer sentences are cut at the last , ; : — before `max`, else at
 *  the last space, else hard. (The model is best up to ~18 s; one huge "sentence" would also block cancelling.) */
export function splitLong(sentence, max = 250) {
  const out = [];
  let s = sentence;
  while (s.length > max) {
    const head = s.slice(0, max);
    let cut = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; "), head.lastIndexOf(": "), head.lastIndexOf(" — "));
    if (cut < max / 3) cut = head.lastIndexOf(" ");
    if (cut < max / 3) cut = max - 1;
    out.push(s.slice(0, cut + 1).trim());
    s = s.slice(cut + 1).trim();
  }
  if (s) out.push(s);
  return out;
}

/** A sentence longer than `max` -> [head ending with a comma, rest]; the head is at least 20 characters. */
export function splitAtComma(sentence, max) {
  if (sentence.length <= max) return [sentence];
  const re = /[,;:]\s+/g;
  let m;
  while ((m = re.exec(sentence))) {
    const cut = m.index + 1;
    if (cut >= 20 && sentence.length - cut >= 20) return [sentence.slice(0, cut), sentence.slice(m.index + m[0].length)];
  }
  return [sentence];
}

// Cyrillic letters of other languages -> the nearest Bulgarian spelling (the G2P knows only Bulgarian letters)
const CYR_MAP = {
  ы: "и", Ы: "И", э: "е", Э: "Е", ё: "йо", Ё: "Йо", і: "и", І: "И", ї: "йи", Ї: "Йи", є: "е", Є: "Е",
  ґ: "г", Ґ: "Г", ў: "у", Ў: "У", ј: "й", Ј: "Й", љ: "л", Љ: "Л", њ: "н", Њ: "Н", ћ: "ч", Ћ: "Ч",
  ђ: "дж", Ђ: "Дж", џ: "дж", Џ: "Дж", ѓ: "г", Ѓ: "Г", ќ: "к", Ќ: "К", ѕ: "дз", Ѕ: "Дз",
};
const BG_LETTER = /[а-яА-ЯѝЍѐЀ]/;
const VOWEL_END = /[аеиоуъюяАЕИОУЪЮЯ]$/;

/** U+0331 right after a word: "read it without a stress" (bgmtts2 0.4.8). It stays in the text the voice reads. */
const NONE = "\u0331";

/** Make arbitrary text safe for the upstream frontend, which throws on: non-Bulgarian Cyrillic letters, '+' that
 *  is not a stress mark (C++, 2+2) and stress marks after consonants. Marks on several vowels of one word are all kept
 *  (each is a stress, bgmtts2 0.4.8), and so is U+0331 at the end of a word that has no marks.
 *  Bulgarian text without such things comes out unchanged. */
export function sanitize(text) {
  let s = String(text ?? "").normalize("NFC").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  s = s.replace(/[\u0400-\u04ff]/g, (c) => CYR_MAP[c] ?? (BG_LETTER.test(c) ? c : " "));
  s = s.replace(/\+(?![аеиоуъюяѝѐАЕИОУЪЮЯЍ\u0400])/g, " плюс ");
  s = s.replace(/(^|[^\p{L}\u0300\u0301\u0331])[\u0300\u0301\u0331]+/gu, "$1");
  s = s.replace(/(?<![\u0400-\u04ff\u0300\u0301\u0331])\u0331+/g, "");
  return s.replace(/[+\u0400-\u04ff\u0300\u0301\u0331]+/g, (w) => {
    let out = "";
    let plus = false; // a '+' stands before the next vowel: that vowel is marked already
    let marked = false;
    for (const ch of w.normalize("NFD")) {
      if (ch === "\u0300" || ch === "\u0301") {
        if (!plus && VOWEL_END.test(out)) { out += ch; marked = true; }
      } else if (ch === "+") {
        out += ch;
        plus = marked = true;
      } else if (ch !== NONE) {
        if (plus && !out.endsWith("+")) plus = false;
        out += ch;
      }
    }
    if (!marked && /\u0331$/.test(w)) out += NONE;
    return out.normalize("NFC");
  });
}

// ---- abbreviations the upstream normalizer leaves as they are (or reads as a sentence end) -------------------
const B0 = "(?<![\\p{L}\\p{N}\\p{M}])"; // start of a word (a stress mark is part of its word)
const ABBR = [
  // "пр. Х." / "сл. Х." / "пр. Христа" -> the forms the normalizer knows
  [/(?<![\p{L}\p{N}\p{M}])(пр|сл)\.\s*Х\.(?!\p{L})/gu, "$1. Хр."],
  [/(?<![\p{L}\p{N}\p{M}])пр\.\s*(?=Христа)/gu, "преди "],
  [/(?<![\p{L}\p{N}\p{M}])сл\.\s*(?=Христа)/gu, "след "],
  [/(?<![\p{L}\p{N}\p{M}])вр\.\s*изп\.\s*/gu, "временно изпълняващ "],
  [/(?<![\p{L}\p{N}\p{M}])гл\.\s*ас\.\s*/gu, "главен асистент "],
  [/(?<![\p{L}\p{N}\p{M}])г-н(?!\p{L})/gu, "господин"], [/(?<![\p{L}\p{N}\p{M}])Г-н(?!\p{L})/gu, "Господин"],
  [/(?<![\p{L}\p{N}\p{M}])г-жа(?!\p{L})/gu, "госпожа"], [/(?<![\p{L}\p{N}\p{M}])Г-жа(?!\p{L})/gu, "Госпожа"],
  [/(?<![\p{L}\p{N}\p{M}])г-ца(?!\p{L})/gu, "госпожица"], [/(?<![\p{L}\p{N}\p{M}])Г-ца(?!\p{L})/gu, "Госпожица"],
  [/(?<![\p{L}\p{N}\p{M}])о-в(?!\p{L})/gu, "остров"],
  [/(?<![\p{L}\p{N}\p{M}])вж\.\s*/gu, "виж "], [/(?<![\p{L}\p{N}\p{M}])Вж\.\s*/gu, "Виж "],
  [/(?<![\p{L}\p{N}\p{M}])ок\.\s*/gu, "около "], [/(?<![\p{L}\p{N}\p{M}])Ок\.\s*/gu, "Около "],
  [/(?<![\p{L}\p{N}\p{M}])св\.\s*(?=\p{Lu})/gu, "свети "], [/(?<![\p{L}\p{N}\p{M}])Св\.\s*(?=\p{Lu})/gu, "Свети "],
  [/(?<![\p{L}\p{N}\p{M}])акад\.\s*/gu, "академик "],
  [/(?<![\p{L}\p{N}\p{M}])ген\.\s*(?=\p{Lu})/gu, "генерал "],
  [/(?<![\p{L}\p{N}\p{M}])срв\.\s*/gu, "сравни "],
  [/(?<![\p{L}\p{N}\p{M}])изд\.\s*(?=\p{Lu}|[„"«])/gu, "издателство "],
  [/(?<![\p{L}\p{N}\p{M}])макс\.\s*/gu, "максимум "],
  [/(?<![\p{L}\p{N}\p{M}])мин\.\s*(?=\d)/gu, "минимум "],
];
const ROMAN = { I: 1, V: 5, X: 10, L: 50, C: 100 };
function roman(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const v = ROMAN[s[i]];
    n += i + 1 < s.length && ROMAN[s[i + 1]] > v ? -v : v;
  }
  return n;
}
const ordSuffix = (n) => {
  const t = n % 100;
  if (t >= 11 && t <= 19) return "ти";
  return { 1: "ви", 2: "ри", 7: "ми", 8: "ми" }[n % 10] ?? "ти";
};

/** Write out abbreviations that the upstream normalizer does not know: "4000 г. пр. Х." (read as "четири хиляди
 *  години преди Христа"; after през/в/от/до it stays an ordinal year), "XIX в." / "V век", "вж.", "ок.", "св.",
 *  "г-н", "акад." ... Text without them comes out unchanged. */
export function expandAbbrev(text) {
  let s = text;
  for (const [re, to] of ABBR) s = s.replace(re, to);
  // years before/after Christ: a cardinal number of years unless it names the year (през 44 г. пр. Хр.)
  s = s.replace(new RegExp(`(?:(${B0}\\p{L}+)(\\s+))?${B0}(\\d{1,3}(?:[ \\u00a0]?\\d{3})*|\\d+)\\s*(?:г\\.|год\\.)\\s*(пр|сл)\\.\\s*Хр\\.`, "gu"),
    (all, word, sp, num, era) => {
      if (word && /^(през|в|във|от|до)$/i.test(word)) return all;
      const n = Number(num.replace(/\D/g, ""));
      return `${word ? word + sp : ""}${n === 1 ? "една година" : `${num} години`} ${era === "пр" ? "преди" : "след"} Христа`;
    });
  // centuries: "XIX в." / "V век" -> "19-ти век" (the normalizer reads it as an ordinal)
  s = s.replace(new RegExp(`${B0}([IVXLC]{1,7})\\s*(?:в\\.|век)`, "gu"), (all, r) => {
    const n = roman(r);
    return n >= 1 && n <= 30 ? `${n}-${ordSuffix(n)} век` : all;
  });
  return s;
}

/** Remove stress marks and the "no stress" sign. */
export const unmark = (s) => s.normalize("NFD").replace(/[\u0300\u0301\u0331]/g, "").normalize("NFC");

/** The model starts each sentence with ~0.7 s of silence and ends with ~0.25 s: trim both (keep 60 ms), then add
 *  a pause by the end mark, scaled with the speed. */
export function pauseFit(w, sentence, speed) {
  const B = 240;
  const nb = Math.floor(w.length / B);
  if (nb < 3) return w.slice();
  let peak = 0;
  for (let i = 0; i < w.length; i++) { const a = Math.abs(w[i]); if (a > peak) peak = a; }
  const rms = new Float32Array(nb);
  for (let b = 0; b < nb; b++) {
    let e = 0;
    for (let i = b * B; i < b * B + B; i++) e += w[i] * w[i];
    rms[b] = Math.sqrt(e / B);
  }
  const loud = (b) => Math.sqrt(((b > 0 ? rms[b - 1] ** 2 : 0) / 2 + rms[b] ** 2 +
    (b < nb - 1 ? rms[b + 1] ** 2 : 0) / 2) / 2) > 0.01 * peak;
  let first = 0;
  while (first < nb && !loud(first)) first++;
  if (first >= nb) return w.slice();
  let last = nb - 1;
  while (last > first && !loud(last)) last--;
  const a = Math.max(0, first * B - 1440);
  const z = Math.min(w.length, (last + 1) * B + 1440);
  const mark = sentence.replace(/["»“”'\s]+$/, "").slice(-1);
  const pad = Math.round(SAMPLE_RATE * (END_PAUSE[mark] ?? 0.65) / speed);
  const out = new Float32Array(z - a + pad);
  out.set(w.subarray(a, z));
  return out;
}

/** Volume of the voice (GAIN), with the peak kept at most 0.97 (upstream). */
export function applyGain(w, vi) {
  const g = GAIN[vi] ?? 1;
  let pk = 0;
  for (let i = 0; i < w.length; i++) { const a = Math.abs(w[i] * g); if (a > pk) pk = a; }
  const sc = pk > 0.97 ? g * 0.97 / pk : g;
  const out = new Float32Array(w.length);
  for (let i = 0; i < w.length; i++) out[i] = w[i] * sc;
  return out;
}

/** De-esser (upstream deEss, bgmtts2 0.3.0): the training data has loud с/ш/ц, the model copies them. Where the share
 *  of energy above hz (zero-phase 2nd-order high-pass, run forward and back) is high, that band goes down by up to db.
 *  With no reduction the sound is untouched. */
export function deEss(x, db = 6, hz = 4500, ratio = 0.35) {
  if (!(db > 0) || x.length < 64) return x;
  const w = Math.tan(Math.PI * hz / SAMPLE_RATE), q = Math.SQRT1_2, n = 1 / (1 + w / q + w * w);
  const b0 = n, b1 = -2 * n, b2 = n, a1 = 2 * (w * w - 1) * n, a2 = (1 - w / q + w * w) * n;
  const bq = (src, dst, rev) => {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const N = src.length;
    for (let k = 0; k < N; k++) {
      const i = rev ? N - 1 - k : k, v = src[i], y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = y; dst[i] = y;
    }
  };
  const hb = new Float32Array(x.length);
  bq(x, hb, false);
  bq(hb, hb, true);
  const sm = (e, ms) => {
    const a = Math.exp(-1 / (ms / 1e3 * SAMPLE_RATE));
    let v = 0;
    for (let i = 0; i < e.length; i++) e[i] = v = a * v + (1 - a) * e[i];
    v = 0;
    for (let i = e.length - 1; i >= 0; i--) e[i] = v = a * v + (1 - a) * e[i];
    return e;
  };
  const eb = sm(hb.map((v) => v * v), 4), ex = sm(Array.from(x, (v) => v * v), 4);
  const lo = ratio, hi = Math.min(0.95, lo + 0.3), out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const r = eb[i] / (ex[i] + 1e-9), t = Math.min(1, Math.max(0, (r - lo) / (hi - lo)));
    out[i] = x[i] - (1 - 10 ** (-db * t * t * (3 - 2 * t) / 20)) * hb[i];
  }
  return out;
}

/** Silence inside a sentence (upstream gatePauses; not applied since bgmtts2 0.3.0, kept for older models): the model keeps a faint tone at the voice's pitch in pauses (a
 *  comma, a dash), heard as a hum. Every run of 10 ms frames quieter than thrDb below the loudest frame that lasts at
 *  least minMs becomes silence, with fadeMs raised-cosine edges. */
export function gatePauses(w, thrDb = -42, minMs = 80, fadeMs = 15) {
  const B = 240, nb = Math.floor(w.length / B);
  if (nb < 3) return w;
  const r = new Float32Array(nb);
  let pk = 0;
  for (let b = 0; b < nb; b++) {
    let e = 0;
    for (let i = b * B; i < b * B + B; i++) e += w[i] * w[i];
    r[b] = Math.sqrt(e / B);
    if (r[b] > pk) pk = r[b];
  }
  if (pk <= 0) return w;
  const thr = pk * 10 ** (thrDb / 20), m = Math.max(1, Math.floor(minMs / 10)), g = new Float32Array(nb).fill(1);
  let any = false;
  for (let i = 0; i < nb;) {
    if (r[i] < thr) {
      let j = i;
      while (j < nb && r[j] < thr) j++;
      if (j - i >= m) { g.fill(0, i, j); any = true; }
      i = j;
    } else i++;
  }
  if (!any) return w;
  const env = new Float32Array(w.length).fill(1);
  for (let b = 0; b < nb; b++) env.fill(g[b], b * B, b * B + B);
  const k = Math.round(fadeMs / 1000 * SAMPLE_RATE), h = new Float32Array(2 * k + 1);
  let hs = 0;
  for (let i = 0; i <= 2 * k; i++) { h[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 1) / (2 * k + 2)); hs += h[i]; }
  const out = new Float32Array(w.length);
  for (let i = 0; i < w.length; i++) {
    const a = Math.max(0, i - k), z = Math.min(w.length - 1, i + k);
    if (env[a] === 1 && env[z] === 1) { out[i] = w[i]; continue; }
    let s = 0;
    for (let j = a; j <= z; j++) s += env[j] * h[j - i + k];
    out[i] = w[i] * s / hs;
  }
  return out;
}

/** Frames (25 ms) per token from the predicted durations (upstream frames()): cumulative rounding (exact tempo,
 *  round half to even like numpy), at most 4 frames for the first token (lead-in silence), at most 1 frame for a
 *  space between two words with no punctuation next to it (25 ms; numbers are not split). */
export function frames(ids, dur, speed, sym) {
  const L = ids.length;
  const d = new Array(L);
  const SP = sym.get(" ");
  const PU = new Set([...".,!?;:—…\"'«»“”–()"].map((c) => sym.get(c)).filter((x) => x !== undefined));
  let cum = 0, prev = 0;
  for (let i = 0; i < L; i++) {
    cum += dur[i] / speed;
    const fl = Math.floor(cum), fr = cum - fl;
    const r = fr > 0.5 ? fl + 1 : fr < 0.5 ? fl : fl % 2 === 0 ? fl : fl + 1;
    d[i] = Math.max(1, r - prev);
    prev = r;
  }
  d[0] = Math.min(d[0], 4);
  for (let i = 1; i < L; i++) {
    if (ids[i] === SP && !PU.has(ids[i - 1]) && (i + 1 >= L || !PU.has(ids[i + 1]))) d[i] = Math.min(d[i], 1);
  }
  return d;
}

/** Time-stretch with the pitch kept (WSOLA, upstream wsola()): rate 2 = twice as fast. 30 ms Hann windows, 50 %
 *  overlap, each next window taken within +-10 ms where it best continues the previous one. */
export function wsola(x, rate, win = 720, tol = 240) {
  const nOut = Math.floor(x.length / rate);
  if (rate === 1) return x;
  if (!nOut) return x.subarray(0, 0);
  const hop = win >> 1;
  const w = new Float32Array(win);
  for (let i = 0; i < win; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / win);
  const xp = new Float32Array(tol + x.length + win + tol + Math.floor(hop * rate) + 1);
  xp.set(x, tol);
  const out = new Float32Array(nOut + win);
  let prev = tol;
  for (let k = 0; k * hop < nOut; k++) {
    const target = tol + Math.round(k * hop * rate);
    let best = target;
    if (k > 0) {
      const lo = Math.max(0, target - tol), hi = target + tol;
      let bc = -Infinity;
      for (let s = lo; s <= hi; s++) {
        let c = 0;
        for (let j = 0; j < win; j++) c += xp[s + j] * xp[prev + hop + j];
        if (c > bc) { bc = c; best = s; }
      }
    }
    for (let j = 0; j < win; j++) out[k * hop + j] += xp[best + j] * w[j];
    prev = best;
  }
  return out.subarray(0, nOut);
}

/** Float32 [-1, 1] -> Int16 PCM. */
export function toInt16(pcm, volume = 1) {
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i] * volume));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/** Loader for a base URL (browser, extension). */
export function urlLoader(base) {
  return async (name) => {
    const r = await fetch(new URL(name, base));
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  };
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const utf8 = (b) => new TextDecoder().decode(b);

export class BgmTTS {
  /**
   * @param {object} o
   * @param {object} o.ort              onnxruntime-web or onnxruntime-node module
   * @param {(name:string)=>Promise<Uint8Array>} o.load   reads a file from ASSET_FILES
   * @param {boolean} [o.stress=true]   load the stress model (else: only fixed and your own stress marks)
   * @param {boolean} [o.voice=true]    load the voice models (false: a planner that only stresses and splits text)
   * @param {(text:string, frac:number)=>void} [o.onStatus]
   * @param {object} [o.sessionOptions] passed to InferenceSession.create
   */
  static async create({ ort, load, stress = true, voice = true, onStatus = () => {},
    sessionOptions = {} }) {
    const t = new BgmTTS();
    t.ort = ort;
    const t0 = Date.now();
    onStatus("Зареждам речника…", 0.05);
    const [numB, vocabB, acrB, enB, symB, voicesB] = await Promise.all([ASSET_FILES.numStress, ASSET_FILES.vocab,
      ASSET_FILES.acronyms, ASSET_FILES.en, ASSET_FILES.symbols, ASSET_FILES.voices].map(load));
    const vocabText = utf8(vocabB);
    t.lex = new Lexicon(JSON.parse(utf8(numB)), vocabText);
    const acr = JSON.parse(utf8(acrB));
    t.g2p = createG2P({
      lex: t.lex,
      en: parseEnLex(utf8(await gunzip(enB))),
      acr: { bg: new Map(Object.entries(acr.bg)), latin: new Map(Object.entries(acr.latin)) },
    });
    t.g2p.textToIpa("Проба.");
    t.sym = new Map(JSON.parse(utf8(symB)).map((s, i) => [s, i]));
    t.voices = JSON.parse(utf8(voicesB));

    if (voice) {
      onStatus("Зареждам гласа…", 0.3);
      const [textB, decB] = await Promise.all([load(ASSET_FILES.text), load(ASSET_FILES.decoder)]);
      [t.textSess, t.decSess] = await Promise.all([
        ort.InferenceSession.create(textB, sessionOptions),
        ort.InferenceSession.create(decB, sessionOptions),
      ]);
      t.hasVoice = t.textSess.inputNames.includes("voice");
    }

    t.stress = null;
    if (stress) {
      onStatus("Зареждам модела за ударения…", 0.6);
      t.stressSess = await ort.InferenceSession.create(await load(ASSET_FILES.stress), sessionOptions);
      t.stress = createStress({ vocabText, lex: t.lex, g2p: t.g2p, names: null });
    }
    t.loadSeconds = (Date.now() - t0) / 1000;
    onStatus("Готово", 1);
    return t;
  }

  _i64(a, dims) { return new this.ort.Tensor("int64", BigInt64Array.from(a.flat(), BigInt), dims); }

  /** Text -> {text, voice}: the same text normalized, with a grave mark (U+0300) after every stressed vowel; `voice` is
   *  what ipa() must be given: the same with U+0331 after the words said without a stress. */
  async stressText(text, { noLex = false } = {}) {
    if (!this.stress) {
      const t = this.g2p.normalizeText(text, { mark: "grave" });
      return { text: t, voice: t, info: [] };
    }
    const { feats, state } = this.stress.prepare(text, { noLex });
    const preds = [];
    for (const f of feats) {
      if (!f) { preds.push(null); continue; }
      const T = f.ids.length;
      const { Nw, V } = f;
      const r = await this.stressSess.run({
        ids: this._i64(f.ids, [1, T]),
        att: this._i64(new Array(T).fill(1), [1, T]),
        tok_word: this._i64(f.tok_word, [1, T]),
        chars: this._i64(f.chars, [Nw, f.L]),
        vpos: this._i64(f.vpos, [Nw, V]),
        vmask: new this.ort.Tensor("bool", Uint8Array.from(f.vmask.flat()), [Nw, V]),
        cap: new this.ort.Tensor("float32", Float32Array.from(f.cap), [Nw]),
      });
      const lg = r.logits.data;
      const p = [];
      for (let w = 0; w < Nw; w++) {
        let m = -Infinity, k = 0;
        for (let v = 0; v < V; v++) if (lg[w * V + v] > m) { m = lg[w * V + v]; k = v; }
        let z = 0;
        for (let v = 0; v < V; v++) z += Math.exp(lg[w * V + v] - m);
        p.push([k, 1 / z]);
      }
      preds.push(p);
    }
    return this.stress.finish(state, preds);
  }

  /** Stressed sentence -> IPA string the voice model reads. */
  ipa(sentence) { return this.g2p.textToIpa(sentence); }

  /** One sentence -> Float32Array at 24 kHz (trimmed, with the end pause). */
  async synthSentence(sentence, { voice = "woman", speed = 1.0 } = {}) {
    if (!(Number.isFinite(speed) && speed > 0)) speed = 1;
    if (speed > STRETCH_ABOVE) {
      const r = await this._synthSentence(sentence, voice, 1);
      return { ...r, pcm: wsola(r.pcm, speed).slice() };
    }
    return this._synthSentence(sentence, voice, speed);
  }

  async _synthSentence(sentence, voice, speed) {
    const ipa = this.ipa(sentence);
    const ids = [0];
    for (const ch of ipa.replaceAll("-", " ")) { const i = this.sym.get(ch); if (i !== undefined) ids.push(i); }
    const L = ids.length;
    const vi = Math.max(0, this.voices.indexOf(voiceName(voice)));
    const V = this.hasVoice ? { voice: this._i64([vi], [1]) } : {};
    const r1 = await this.textSess.run({ tokens: this._i64(ids, [1, L]), ...V });
    const dur = r1.dur.data;
    const d = frames(ids, dur, speed, this.sym);
    let T = 0;
    for (let i = 0; i < L; i++) T += d[i];
    const aln = new Float32Array(L * T);
    for (let i = 0, f = 0; i < L; i++) for (let k = 0; k < d[i]; k++) aln[i * T + f++] = 1;
    const r2 = await this.decSess.run({
      h: r1.h, t_en: r1.t_en, aln: new this.ort.Tensor("float32", aln, [1, L, T]), ...V,
    });
    const w = applyGain(deEss(r2.wav.data), vi);
    return { pcm: pauseFit(w.subarray(0, Math.max(0, w.length - 50)), sentence, speed), ipa };
  }

  /** Text -> async iterator of the sentences that will be spoken: {voice, text (stressed), plain}.
   *  Works block by block (lines, then ~300 characters), so long texts start quickly.
   *  firstMax: cut the first sentence at a comma when it is longer (earlier first sound on slow devices). */
  async *sentences(text, { voice = "woman", stress = true, signal, firstMax = 0, tags = true } = {}) {
    let first = true;
    const clean = expandAbbrev(sanitize(text));
    const segs = tags ? splitVoices(clean, voice) : [{ voice: voiceName(voice), text: clean }];
    for (const seg of segs) {
      // a text that is only symbols or one letter ("?", "...", "т"): say their names (screen readers send such texts)
      const segText = aloneText(seg.text) ?? seg.text;
      for (const block of splitBlocks(segText)) {
        if (signal?.aborted) return;
        const s = await this._stressBlock(block, stress);
        if (s === null) continue;
        for (const sentence of splitSentences(s).flatMap((x) => splitLong(x))) {
          const parts = first && firstMax ? splitAtComma(sentence, firstMax) : [sentence];
          first = false;
          for (const p of parts) yield { voice: seg.voice, text: p, plain: unmark(p) };
        }
      }
    }
  }

  /** Stress one block; on a frontend error fall back to the fixed stresses only, then skip the block (null). */
  async _stressBlock(block, stress) {
    try {
      return stress ? (await this.stressText(block)).voice : this.g2p.normalizeText(block, { mark: "grave" });
    } catch (e) {
      this.onWarning?.(`stress: ${e.message}`);
      try { return this.g2p.normalizeText(block, { stress: false }); } catch { return null; }
    }
  }

  /** All sentences at once (short texts, tests). */
  async plan(text, opts = {}) {
    const out = [];
    for await (const s of this.sentences(text, opts)) out.push(s);
    return out;
  }

  /**
   * Text -> async iterator of sentence chunks:
   *   {index, voice, text, plain, ipa, pcm: Float32Array, sampleRate}
   * Stops early when `signal` is aborted.
   */
  async *synth(text, { voice = "woman", speed = 1.0, stress = true, signal } = {}) {
    let index = 0;
    for await (const s of this.sentences(text, { voice, stress, signal })) {
      if (signal?.aborted) return;
      let r;
      try { r = await this.synthSentence(s.text, { voice: s.voice, speed }); } catch (e) {
        this.onWarning?.(`synth: ${e.message}`);
        continue;
      }
      const { pcm, ipa } = r;
      if (signal?.aborted) return;
      yield { index: index++, ...s, ipa, pcm, sampleRate: SAMPLE_RATE };
    }
  }

  /** Whole text -> one Float32Array. */
  async synthAll(text, opts = {}) {
    const parts = [];
    for await (const c of this.synth(text, opts)) parts.push(c.pcm);
    const out = new Float32Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
}

/** 16-bit mono WAV file bytes. */
export function encodeWav(pcm, sampleRate = SAMPLE_RATE) {
  const data = toInt16(pcm);
  const buf = new ArrayBuffer(44 + data.byteLength);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + data.byteLength, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true);
  v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, data.byteLength, true);
  new Int16Array(buf, 44).set(data);
  return new Uint8Array(buf);
}
