// bgmtts text frontend for Android: runs in QuickJS inside the TTS service (bundled by scripts/build_android.mjs).
//
// Synchronous on purpose: the stress model runs in Kotlin (onnxruntime-android) through the host function
// globalThis.__stressRun(featsJson) -> predsJson, so no promises cross the JS/Kotlin boundary.
// Everything that touches text is the same code as in the browser extensions (core/engine.js + upstream g2p).
//
//   bgm.init({numStress, vocab, acronyms, en, symbols, stress})   (strings; `en` is the un-gzipped en_bg.tsv)
//   bgm.blocks(text, voice, tags) -> JSON [{voice, text}]           (sanitize, abbreviations, voice tags, blocks)
//   bgm.sentences(block, stress)  -> JSON [{text, plain, ids}]      (stress, sentences, IPA -> symbol ids)
//   bgm.symInfo()                 -> JSON {space, punct: [...]}     (for frames() in Kotlin)

import { Lexicon } from "../../core/upstream/g2p/lexicon.js";
import { createG2P, parseEnLex } from "../../core/upstream/g2p/text.js";
import { aloneText } from "../../core/upstream/g2p/normalize.js";
import { createStress } from "../../core/upstream/stress.js";
import {
  sanitize, expandAbbrev, splitVoices, voiceName, splitBlocks, splitSentences, splitLong, unmark,
  splitAtComma,
} from "../../core/engine.js";

let g2p = null;
let stress = null;
let sym = null;

function init({ numStress, vocab, acronyms, en, symbols, useStress = true }) {
  const lex = new Lexicon(JSON.parse(numStress), vocab);
  const acr = JSON.parse(acronyms);
  g2p = createG2P({
    lex,
    en: parseEnLex(en),
    acr: { bg: new Map(Object.entries(acr.bg)), latin: new Map(Object.entries(acr.latin)) },
  });
  g2p.textToIpa("Проба.");
  sym = new Map(JSON.parse(symbols).map((s, i) => [s, i]));
  stress = useStress ? createStress({ vocabText: vocab, lex, g2p, names: null }) : null;
  return "ok";
}

function blocks(text, voice = "woman", tags = false) {
  const clean = expandAbbrev(sanitize(text));
  const segs = tags ? splitVoices(clean, voice) : [{ voice: voiceName(voice), text: clean }];
  const out = [];
  for (const seg of segs) {
    const segText = aloneText(seg.text) ?? seg.text;
    for (const b of splitBlocks(segText)) out.push({ voice: seg.voice, text: b });
  }
  return JSON.stringify(out);
}

function stressText(block) {
  const { feats, state } = stress.prepare(block);
  const preds = feats.map((f) => {
    if (!f) return null;
    const r = globalThis.__stressRun(JSON.stringify(f));
    if (!r) throw new Error("stress model failed");
    return JSON.parse(r);
  });
  return stress.finish(state, preds).voice;
}

/** Stress one block; on a frontend error fall back to the fixed stresses only, then skip the block (as engine.js). */
function stressBlock(block, useStress) {
  try {
    return useStress && stress ? stressText(block) : g2p.normalizeText(block, { mark: "grave" });
  } catch (e) {
    console.warn(`stress: ${e.message}`);
    try { return g2p.normalizeText(block, { stress: false }); } catch { return null; }
  }
}

// firstMax: cut the first sentence at a comma when it is longer (earlier first sound), as core/engine.js
function sentences(block, useStress = true, firstMax = 0) {
  const s = stressBlock(block, useStress);
  if (s === null) return "[]";
  const out = [];
  const all = splitSentences(s).flatMap((x) => splitLong(x));
  if (firstMax > 0 && all.length) all.splice(0, 1, ...splitAtComma(all[0], firstMax));
  for (const sentence of all) {
    let ipa;
    try { ipa = g2p.textToIpa(sentence); } catch (e) { console.warn(`g2p: ${e.message}`); continue; }
    const ids = [0];
    for (const ch of ipa.replaceAll("-", " ")) { const i = sym.get(ch); if (i !== undefined) ids.push(i); }
    if (ids.length > 1) out.push({ text: sentence, plain: unmark(sentence), ids });
  }
  return JSON.stringify(out);
}

function symInfo() {
  const punct = [...".,!?;:—…\"'«»“”–()"].map((c) => sym.get(c)).filter((x) => x !== undefined);
  return JSON.stringify({ space: sym.get(" "), punct });
}

globalThis.bgm = { init, blocks, sentences, symInfo };
