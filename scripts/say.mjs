// node scripts/say.mjs "Текст" out.wav [woman|man] [speed]
import { writeFile } from "node:fs/promises";
import { createNodeTTS } from "../core/node.js";
import { encodeWav, SAMPLE_RATE } from "../core/engine.js";

const [text = "Здравейте! Това е тест.", out = "out/say.wav", voice = "woman", speed = "1"] = process.argv.slice(2);
const tts = await createNodeTTS();
console.log(`loaded in ${tts.loadSeconds.toFixed(2)} s`);
const t0 = performance.now();
let n = 0;
const parts = [];
for await (const c of tts.synth(text, { voice, speed: Number(speed) })) {
  console.log(`[${c.index + 1}/${c.count}] ${c.voice}: ${c.text}`);
  parts.push(c.pcm); n += c.pcm.length;
}
const pcm = new Float32Array(n); let o = 0; for (const p of parts) { pcm.set(p, o); o += p.length; }
const dt = (performance.now() - t0) / 1000;
console.log(`${(n / SAMPLE_RATE).toFixed(2)} s audio in ${dt.toFixed(2)} s (${(n / SAMPLE_RATE / dt).toFixed(1)}x real time)`);
await writeFile(out, encodeWav(pcm));
console.log("->", out);
