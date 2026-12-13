import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { expandAbbrev, sanitize, splitLong, splitVoices, splitSentences, splitBlocks, pauseFit, encodeWav, toInt16, voiceName, gatePauses, deEss, applyGain, SAMPLE_RATE } from "../engine.js";

test("expandAbbrev", () => {
  assert.equal(expandAbbrev("около 4000 г. пр. Х. в Месопотамия"), "около 4000 години преди Христа в Месопотамия");
  assert.equal(expandAbbrev("1 г. сл. Хр."), "една година след Христа");
  assert.equal(expandAbbrev("през 44 г. пр. Х."), "през 44 г. пр. Хр."); // the year itself: ordinal (normalizer)
  assert.equal(expandAbbrev("през XIX в. в Европа"), "през 19-ти век в Европа");
  assert.equal(expandAbbrev("V век, XXI век, XVII в."), "5-ти век, 21-ви век, 17-ти век");
  assert.equal(expandAbbrev("вж. стр. 5, ок. 20 души, г-н Иванов, св. Иван"), "виж стр. 5, около 20 души, господин Иванов, свети Иван");
  assert.equal(expandAbbrev("Обикновен текст. В 1878 г. е Освобождението."), "Обикновен текст. В 1878 г. е Освобождението.");
});

test("voiceName", () => {
  assert.equal(voiceName("Мъж"), "man");
  assert.equal(voiceName("жена"), "woman");
  assert.equal(voiceName(undefined), "woman");
  assert.equal(voiceName("Симеон"), "man");
  assert.equal(voiceName("симона"), "woman");
  assert.deepEqual(splitVoices("[Симеон] А. [симона] Б."), [{ voice: "man", text: "А." }, { voice: "woman", text: "Б." }]);
  assert.equal(voiceName("Симона 2"), "woman2");
  assert.equal(voiceName("мъж2"), "man2");
  assert.deepEqual(splitVoices("[жена2] А. [симеон 2] Б. [man2] В. [мъж] Г."), [{ voice: "woman2", text: "А." },
    { voice: "man2", text: "Б." }, { voice: "man2", text: "В." }, { voice: "man", text: "Г." }]);
  assert.throws(() => voiceName("robot"));
  assert.equal(voiceName("Симона 3"), "woman3");
  assert.deepEqual(splitVoices("[жена3] А. [woman 3] Б."), [{ voice: "woman3", text: "А." }, { voice: "woman3", text: "Б." }]);
  assert.throws(() => voiceName("жена4"));
});

test("gatePauses silences a long quiet run, applyGain keeps the peak <= 0.97", () => {
  const w = new Float32Array(SAMPLE_RATE); // 0.5 s tone, 0.2 s hum at -50 dB, 0.3 s tone
  for (let i = 0; i < w.length; i++) {
    const a = i < 12000 || i >= 16800 ? 0.5 : 0.5 * 10 ** (-50 / 20);
    w[i] = a * Math.sin(2 * Math.PI * 200 * i / SAMPLE_RATE);
  }
  const g = gatePauses(w);
  let hum = 0;
  for (let i = 13000; i < 15800; i++) hum = Math.max(hum, Math.abs(g[i]));
  assert.equal(hum, 0);
  assert.equal(g[6000], w[6000]);
  const loud = applyGain(new Float32Array([0.9, -0.5]), 0);
  assert.ok(Math.abs(loud[0] - 0.97) < 1e-6);
});

test("splitVoices", () => {
  assert.deepEqual(splitVoices("[жена] Здравей! [мъж] Здравей и на теб.", "man"), [
    { voice: "woman", text: "Здравей!" }, { voice: "man", text: "Здравей и на теб." }]);
  assert.deepEqual(splitVoices("Без таг.", "мъж"), [{ voice: "man", text: "Без таг." }]);
  assert.deepEqual(splitVoices("[man]  [woman] x"), [{ voice: "woman", text: "x" }]);
});

test("splitSentences joins short sentences", () => {
  assert.deepEqual(splitSentences("Да. Не. Това е по-дълго изречение. Край!"),
    ["Да. Не. Това е по-дълго изречение.", "Край!"]);
});

test("splitBlocks: lines, sentence ends with a space, max length", () => {
  assert.deepEqual(splitBlocks("Заглавие\nПърво. Второ!\n\n  \nТрето"), ["Заглавие", "Първо. Второ!", "Трето"]);
  assert.deepEqual(splitBlocks("Цената е 2.5 лв. Край.", 12), ["Цената е 2.5 лв.", "Край."]);
  const long = "Едно изречение тук. ".repeat(40);
  const blocks = splitBlocks(long, 100);
  assert.ok(blocks.every((b) => b.length <= 100), "blocks fit");
  assert.equal(blocks.join(" "), long.trim());
});

test("sanitize: unchanged Bulgarian, fixed input the frontend would reject", () => {
  for (const ok of ["Добър ден! Как сте?", "муз+ика и му́зика", "Тя ѝ каза.", "C# и Java"]) assert.equal(sanitize(ok), ok.normalize("NFC"));
  assert.equal(sanitize("C++"), "C плюс  плюс ");
  assert.equal(sanitize("2+2"), "2 плюс 2");
  assert.equal(sanitize("Это ёж"), "Ето йож");
  assert.equal(sanitize("Ђорђе"), "Джордже");
  assert.equal(sanitize("Стрес̀"), "Стрес");
  assert.equal(sanitize("дво\u0300ета\u0300жен").normalize("NFD"), "дво\u0300ета\u0300жен".normalize("NFD")); // several marks: all kept
  assert.equal(sanitize("+у\u0301ра"), "+ура"); // one vowel marked twice
  assert.equal(sanitize("според\u0331 x\u0331"), "според\u0331 x"); // "no stress" only after a Bulgarian word
  assert.equal(sanitize("a\u0007b"), "a b");
});

test("splitLong caps pieces at a comma or space", () => {
  assert.deepEqual(splitLong("кратко"), ["кратко"]);
  const s = "дума ".repeat(120).trim();
  const parts = splitLong(s, 250);
  assert.ok(parts.every((p) => p.length <= 250));
  assert.equal(parts.join(" "), s);
  assert.deepEqual(splitLong(`${"а".repeat(100)}, ${"б".repeat(100)}`, 150), [`${"а".repeat(100)},`, "б".repeat(100)]);
  assert.ok(splitLong("я".repeat(600), 250).every((p) => p.length <= 250));
});

test("pauseFit trims silence and adds the end pause", () => {
  const w = new Float32Array(SAMPLE_RATE); // 1 s: silence, 0.2 s tone, silence
  for (let i = 12000; i < 16800; i++) w[i] = Math.sin(i / 5) * 0.5;
  const out = pauseFit(w, "Край?", 1);
  assert.ok(Math.abs(out.length - (4800 + 2 * 1440 + 0.8 * SAMPLE_RATE)) <= 480, `length ${out.length}`);
});

test("encodeWav header", () => {
  const b = encodeWav(new Float32Array([0, 1, -1]));
  assert.equal(new TextDecoder().decode(b.slice(0, 4)), "RIFF");
  assert.equal(b.length, 44 + 6);
  assert.deepEqual([...toInt16(new Float32Array([1, -1, 2]))], [32767, -32768, 32767]);
});

const assets = new URL("../../build/assets/text.fp16.onnx", import.meta.url);
test("synthesis with onnxruntime-node", { skip: !existsSync(assets) && "run npm run assets first" }, async () => {
  const { createNodeTTS } = await import("../node.js");
  const tts = await createNodeTTS();
  assert.deepEqual(tts.voices, ["woman", "man", "woman2", "man2", "woman3"]);
  // the stress mark is a combining grave accent (U+0300) after the vowel
  assert.equal((await tts.stressText("Здравейте, как сте?")).text, "Здравѐйте, как сте?");
  const chunks = [];
  for await (const c of tts.synth("[жена] Здравейте, как сте днес? [мъж] Много добре, благодаря. [жена2] Радвам се да го чуя. [мъж2] И аз, приятелю. [жена3] Чудесно!")) chunks.push(c);
  assert.deepEqual(chunks.map((c) => c.voice), ["woman", "man", "woman2", "man2", "woman3"]);
  for (const c of chunks) assert.ok(c.pcm.length > SAMPLE_RATE * 0.8, "at least 0.8 s per sentence");
  const ac = new AbortController();
  ac.abort();
  const none = [];
  for await (const c of tts.synth("Нещо.", { signal: ac.signal })) none.push(c);
  assert.equal(none.length, 0);
});
