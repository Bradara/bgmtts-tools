// Shared check for the bundled synchronous frontend (android/js/frontend.js, used by Android in QuickJS and by
// macOS in JavaScriptCore): run the bundle in Node with onnxruntime-node as __stressRun and compare its sentences
// with BgmTTS.plan() from core/engine.js on core/test/sentences.txt.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Run the stress model on one feature set (as Engine.stressRun on the devices) -> JSON [[vowel, conf], ...]. */
export async function runStress(ort, sess, f, { u8Mask = false } = {}) {
  const T = f.ids.length, { Nw, V } = f;
  const i64 = (a, dims) => new ort.Tensor("int64", BigInt64Array.from(a.flat(), BigInt), dims);
  const mask = Uint8Array.from(f.vmask.flat());
  const r = await sess.run({
    ids: i64(f.ids, [1, T]), att: i64(new Array(T).fill(1), [1, T]), tok_word: i64(f.tok_word, [1, T]),
    chars: i64(f.chars, [Nw, f.L]), vpos: i64(f.vpos, [Nw, V]),
    vmask: new ort.Tensor(u8Mask ? "uint8" : "bool", mask, [Nw, V]),
    cap: new ort.Tensor("float32", Float32Array.from(f.cap), [Nw]),
  });
  const lg = r.logits.data, p = [];
  for (let w = 0; w < Nw; w++) {
    let m = -Infinity, k = 0;
    for (let v = 0; v < V; v++) if (lg[w * V + v] > m) { m = lg[w * V + v]; k = v; }
    let z = 0;
    for (let v = 0; v < V; v++) z += Math.exp(lg[w * V + v] - m);
    p.push([k, 1 / z]);
  }
  return { json: JSON.stringify(p), logits: lg };
}

/** Load the bundle from `dir` (frontend.js + data files) into globalThis.bgm. */
export async function loadBundle(dir) {
  new Function(await readFile(join(dir, "frontend.js"), "utf8"))();
  const bgm = globalThis.bgm;
  const rd = (f) => readFile(join(dir, f), "utf8");
  bgm.init({ numStress: await rd("num_stress.json"), vocab: await rd("vocab.txt"), acronyms: await rd("acronyms.json"),
    en: await rd("en_bg.tsv"), symbols: await rd("symbols.json") });
  return bgm;
}

export async function testLines() {
  return (await readFile(join(root, "core", "test", "sentences.txt"), "utf8"))
    .split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#"));
}

/**
 * The stress features the bundle asks for on one block: pass 1 collects them with dummy answers.
 * The bridge is synchronous and onnxruntime-node is not, so the real predictions come in a second pass.
 */
export function collectFeats(bgm, block) {
  const pending = [];
  globalThis.__stressRun = (json) => { pending.push(json); return JSON.stringify(Array(JSON.parse(json).Nw).fill([0, 0])); };
  bgm.sentences(block, true);
  return pending;
}

/** Compare the bundle in `dir` with core/engine.js; `stressModel` is the model file the device uses. */
export async function checkFrontend(dir, { stressModel, u8Mask = false } = {}) {
  const ort = await import("onnxruntime-node");
  const { createNodeTTS } = await import("../core/node.js");
  const tts = await createNodeTTS({ voice: false });
  const sess = stressModel ? await ort.InferenceSession.create(stressModel) : tts.stressSess;
  const bgm = await loadBundle(dir);
  const cache = new Map();
  const lines = await testLines();
  let bad = 0;
  for (const line of lines) {
    const want = (await tts.plan(line, { tags: false })).map((s) => s.text);
    const got = [];
    for (const b of JSON.parse(bgm.blocks(line, "woman", false))) {
      for (const j of collectFeats(bgm, b.text)) cache.set(j, (await runStress(ort, sess, JSON.parse(j), { u8Mask })).json);
      globalThis.__stressRun = (json) => cache.get(json) ?? (() => { throw new Error("no prediction"); })();
      got.push(...JSON.parse(bgm.sentences(b.text, true)).map((s) => s.text));
    }
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) { bad++; console.log(`DIFF ${line}\n  want ${JSON.stringify(want)}\n  got  ${JSON.stringify(got)}`); }
  }
  console.log(`frontend check: ${lines.length - bad}/${lines.length} same as core/engine.js`);
  return bad === 0;
}
