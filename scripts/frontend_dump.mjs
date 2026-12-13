// node scripts/frontend_dump.mjs file.txt -> JSON [{input, stressed, sentences:[{text, ipa, samples}]}] on stdout
import { readFile } from "node:fs/promises";
import { createNodeTTS } from "../core/node.js";
import { splitSentences } from "../core/engine.js";

const lines = (await readFile(process.argv[2], "utf8")).split(/\r?\n/).filter((l) => l.trim());
const audio = process.argv.includes("--audio");
const tts = await createNodeTTS();
const out = [];
for (const input of lines) {
  const { text: stressed, voice } = await tts.stressText(input);
  const sentences = [];
  for (const s of splitSentences(voice)) {
    sentences.push({ text: s, ipa: tts.ipa(s), samples: audio ? (await tts.synthSentence(s)).pcm.length : null });
  }
  out.push({ input, stressed, sentences });
}
process.stdout.write(JSON.stringify(out));
