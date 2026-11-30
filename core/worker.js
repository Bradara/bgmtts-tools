// Module Web Worker around core/engine.js (onnxruntime-web, WASM). core/client.js runs one "planner" worker
// (stress + sentence split) and one or more "voice" workers (one sentence -> PCM each).
//
// in:  {type:"init", stress?, stressModel?, voice?, threads?}   stressModel: small (shipped) | base | large (core/models.js)
//      {type:"plan", id, text, voice?, firstMax?}      -> "sentence"* then "planned"
//      {type:"synthSentence", id, index, text, voice?, speed?}   -> "pcm"
//      {type:"cancel", id}                             (plan only; id "*" = everything)
//      {type:"stressText", id, text}                   -> "stressText"
// out: {type:"status", text, frac}
//      {type:"ready", loadSeconds, voices, threads}
//      {type:"sentence", id, index, voice, text, plain}
//      {type:"planned", id, count, stopped}
//      {type:"pcm", id, index, ipa, pcm:Float32Array, sampleRate}   (pcm transferred)
//      {type:"stressText", id, text}
//      {type:"error", id, index?, where, message}

import * as ort from "../vendor/ort/ort.wasm.min.mjs";
import { BgmTTS, urlLoader, SAMPLE_RATE } from "./engine.js";
import { STRESS_MODELS, loadInstalled, stressModelName } from "./models.js";

const post = (m, transfer = []) => self.postMessage(m, transfer);
let tts = null;
let ready = null;
let queue = Promise.resolve();
const plans = new Map(); // id -> AbortController

async function init({ stress = true, stressModel = "small", voice = true, threads } = {}) {
  ort.env.wasm.wasmPaths = new URL("../vendor/ort/", import.meta.url).href;
  const n = threads ?? (self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1);
  ort.env.wasm.numThreads = n;
  const assets = urlLoader(new URL("../assets/", import.meta.url));
  // a downloaded model comes from the Cache API; if it is not there (deleted), the shipped small one is used
  let model = stressModelName(stressModel);
  let modelBytes = null;
  if (stress && !STRESS_MODELS[model].builtin) {
    modelBytes = await loadInstalled(model).catch(() => null);
    if (!modelBytes) model = "small";
  }
  const stressFile = STRESS_MODELS[model].file;
  tts = await BgmTTS.create({
    ort,
    load: (name) => (name === stressFile && modelBytes ? Promise.resolve(modelBytes) : assets(name)),
    stress,
    stressFile,
    voice,
    onStatus: (text, frac) => post({ type: "status", text, frac }),
  });
  modelBytes = null;
  post({ type: "ready", loadSeconds: tts.loadSeconds, voices: tts.voices, threads: n, stressModel: stress ? model : null });
}

async function plan({ id, text, voice = "woman", firstMax = 0, tags = true }) {
  const ac = plans.get(id);
  let index = 0;
  for await (const s of tts.sentences(text, { voice, firstMax, tags, signal: ac.signal })) {
    post({ type: "sentence", id, index: index++, ...s });
  }
  post({ type: "planned", id, count: index, stopped: ac.signal.aborted });
}

async function synthSentence({ id, index, text, voice = "woman", speed = 1 }) {
  let r;
  try {
    r = await tts.synthSentence(text, { voice, speed });
  } catch (e) {
    // one bad sentence must not end the whole reading: a short silence instead
    r = { pcm: new Float32Array(SAMPLE_RATE / 10), ipa: "", warning: e?.message || String(e) };
  }
  const { pcm, ipa } = r;
  post({ type: "pcm", id, index, ipa, pcm, sampleRate: SAMPLE_RATE }, [pcm.buffer]);
}

const enqueue = (m, fn) => {
  const fail = (e) => post({ type: "error", id: m.id, index: m.index, where: m.type, message: e?.message || String(e) });
  queue = queue.then(() => ready).then(() => fn(m)).catch(fail);
  return queue;
};

self.onmessage = ({ data: m }) => {
  switch (m.type) {
    case "init":
      ready = ready || init(m).catch((e) => {
        ready = null;
        post({ type: "error", where: "init", message: e?.message || String(e) });
        throw e;
      });
      ready.catch(() => {});
      break;
    case "plan":
      plans.set(m.id, new AbortController());
      enqueue(m, plan).finally(() => plans.delete(m.id));
      break;
    case "synthSentence":
      enqueue(m, synthSentence);
      break;
    case "cancel":
      for (const [id, ac] of plans) if (m.id === "*" || id === m.id) ac.abort();
      break;
    case "stressText":
      enqueue(m, async () => post({ type: "stressText", id: m.id, text: (await tts.stressText(m.text)).text }));
      break;
  }
};
