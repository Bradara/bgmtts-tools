// Audiobook from a .txt book: the narrator and the dialogue in different voices, one audio file per chapter.
//
//   node scripts/audiobook.mjs book.txt [options]
//
//   --out DIR            output folder (default out/<book name>)
//   --narrator VOICE     voice of the narration (default мъж)
//   --dialogue V1[,V2]   voice(s) of the direct speech; several take turns paragraph by paragraph (default жена)
//   --speed N            0.5–2 (default 1)
//   --format mp3|wav     default mp3 when ffmpeg is on PATH, else wav
//   --bitrate 64k        mp3 bitrate
//   --jobs N             chapters made at the same time, each in its own process (default: by the CPU, at most 6)
//   --dry-run            only write the tagged text (<out>/<book>.tagged.txt) to check and correct it by hand;
//                        then make the book from that file with --tagged
//   --tagged             the input already has voice tags ([мъж], [жена], ...): read it as it is
//   --one-file           no chapters: the whole book in one file
//   --chapters REGEX     chapter heading pattern (a whole line; case ignored)
//   --force              make again the chapters whose files exist (by default they are skipped, so a stopped run
//                        goes on where it was)
//   --only LIST          only these chapters, e.g. 1,3,5-7 (numbers as in the file names)
//   --progress json      progress as JSON lines on stdout (for scripts/studio.mjs) instead of text
//
// Voices: жена / мъж / жена2 / мъж2 / жена3 (or woman, man, ..., симона, симеон, ...).
// The text is UTF-8 or Windows-1251. Rules for the dialogue: scripts/dialogue.mjs.
import { readFile, writeFile, mkdir, rename, open, rm, access } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { availableParallelism } from "node:os";
import { createInterface } from "node:readline";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SAMPLE_RATE, toInt16, voiceName } from "../core/engine.js";
import { decodeText, splitChapters, tagParagraphs } from "./dialogue.mjs";

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" }, narrator: { type: "string", default: "мъж" }, dialogue: { type: "string", default: "жена" },
    speed: { type: "string", default: "1" }, format: { type: "string" }, bitrate: { type: "string", default: "64k" },
    jobs: { type: "string" }, "dry-run": { type: "boolean" }, tagged: { type: "boolean" },
    "one-file": { type: "boolean" }, chapters: { type: "string" }, force: { type: "boolean" },
    only: { type: "string" }, progress: { type: "string" }, help: { type: "boolean", short: "h" },
    // internal: a worker process making one chapter
    worker: { type: "string" }, threads: { type: "string" },
  },
});
if (opt.help || positionals.length !== 1) {
  const head = (await readFile(new URL(import.meta.url), "utf8")).split(/\r?\n/).filter((l) => l.startsWith("//"));
  console.log(head.slice(0, head.findIndex((l) => l.startsWith("// Voices")) + 2).map((l) => l.slice(3)).join("\n"));
  process.exit(opt.help ? 0 : 1);
}

const input = resolve(positionals[0]);
const name = basename(input, extname(input)).replace(/\.tagged$/, "");
const outDir = resolve(opt.out ?? join("out", name));
const narrator = voiceName(opt.narrator);
const dialogue = opt.dialogue.split(",").map(voiceName);
const speed = Number(opt.speed);
if (!(speed >= 0.5 && speed <= 2)) throw new Error("--speed: 0.5–2");
const isWorker = opt.worker !== undefined;
const hasFfmpeg = opt.format === "wav" || spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const format = opt.format ?? (hasFfmpeg ? "mp3" : "wav");
if (!["mp3", "wav"].includes(format)) throw new Error("--format: mp3 or wav");
if (format === "mp3" && !hasFfmpeg) throw new Error("mp3 needs ffmpeg on PATH (or use --format wav)");

// ---- text -> chapters of tagged paragraphs ----------------------------------------------------------------------
const text = decodeText(await readFile(input));
const chapters = splitChapters(text, { one: opt["one-file"], re: opt.chapters && new RegExp(opt.chapters, "iu") });
if (!opt.tagged) for (const c of chapters) c.paragraphs = tagParagraphs(c.paragraphs, { narrator, dialogue });
const lengthOf = (c) => c.paragraphs.reduce((a, p) => a + p.length, 0);
const safe = (s) => s.replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
const width = Math.max(2, String(chapters.length).length);
const numberOf = (i) => String(i + 1).padStart(width, "0");
const fileOf = (c, i) => join(outDir, chapters.length === 1 ? `${safe(name)}.${format}` : `${numberOf(i)} ${safe(c.title)}.${format}`);
const fmtTime = (s) => `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

if (isWorker) await worker(Number(opt.worker));
else await main();

/** "1,3,5-7" -> Set of chapter indexes (from 0) */
function parseOnly(list) {
  const out = new Set();
  for (const part of list.split(",").map((x) => x.trim()).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new Error(`--only: bad part '${part}'`);
    for (let n = Number(m[1]); n <= Number(m[2] ?? m[1]); n++) out.add(n - 1);
  }
  return out;
}

// ---- the main process: tagged text, then the chapters shared among the worker processes --------------------------
async function main() {
  const json = opt.progress === "json";
  const log = (...a) => { if (!json) console.log(...a); };
  const emit = (event, data = {}) => { if (json) console.log(JSON.stringify({ event, ...data })); };
  const only = opt.only ? parseOnly(opt.only) : null;
  await mkdir(outDir, { recursive: true });
  if (!opt.tagged) {
    // the tagged text may hold corrections made by hand: only --dry-run writes over it
    const tagged = join(outDir, `${name}.tagged.txt`);
    if (opt["dry-run"] || !(await exists(tagged))) {
      await writeFile(tagged, chapters.map((c) => c.paragraphs.join("\n")).join("\n\n") + "\n");
      log(`tagged text -> ${tagged}`);
    }
  }
  const chars = chapters.reduce((a, c) => a + lengthOf(c), 0);
  log(`${chapters.length} chapter(s), ${chars} characters; ` +
    (opt.tagged ? "voices from the tags" : `narrator ${narrator}, dialogue ${dialogue.join(", ")}`));
  if (opt["dry-run"]) return;

  const todo = [];
  let doneChars = 0;
  for (const [i, c] of chapters.entries()) {
    if (only && !only.has(i)) doneChars += lengthOf(c);
    else if (!opt.force && await exists(fileOf(c, i))) {
      log(`[${numberOf(i)}/${chapters.length}] exists, skipped: ${basename(fileOf(c, i))}`);
      emit("skipped", { chapter: i, file: basename(fileOf(c, i)) });
      doneChars += lengthOf(c);
    } else todo.push(i);
  }
  emit("start", { chapters: todo, count: chapters.length });
  // several processes with one thread each are faster than one process with many (the audio post-processing is JS)
  const jobs = Math.max(1, Math.min(todo.length, Number(opt.jobs ?? Math.min(6, Math.floor(availableParallelism() / 3)))));
  const threads = jobs === 1 ? 4 : 1;
  if (todo.length) log(`${todo.length} chapter(s) to make, ${jobs} at a time`);

  const t0 = performance.now();
  const partial = new Map();
  let audio = 0;
  let failed = 0;
  const status = () => {
    if (json) return;
    const now = doneChars + [...partial.values()].reduce((a, b) => a + b, 0);
    process.stdout.write(`\r  ${(now / chars * 100).toFixed(1)}% of the book, ${fmtTime((performance.now() - t0) / 1000)}   `);
  };
  const args = process.argv.slice(2).filter((a, k, all) => !/^--(jobs|only|progress)(=|$)/.test(a) &&
    !/^--(jobs|only|progress)$/.test(all[k - 1]));
  const queue = [...todo];
  await Promise.all(Array.from({ length: jobs }, async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args, "--worker", String(i),
        "--threads", String(threads)], { stdio: ["ignore", "pipe", "inherit"] });
      partial.set(i, 0);
      let result = null;
      for await (const line of createInterface({ input: child.stdout })) {
        const m = JSON.parse(line);
        if (m.chars !== undefined) {
          partial.set(i, m.chars);
          status();
          emit("progress", { chapter: i, chars: m.chars, of: lengthOf(chapters[i]) });
        }
        if (m.seconds !== undefined) result = m;
      }
      const [code] = child.exitCode === null ? await once(child, "exit") : [child.exitCode];
      partial.delete(i);
      if (code !== 0 || !result) {
        failed++;
        log(`\r[${numberOf(i)}/${chapters.length}] FAILED (exit ${code})`.padEnd(60));
        emit("failed", { chapter: i, code });
        continue;
      }
      doneChars += lengthOf(chapters[i]);
      audio += result.seconds;
      const dt = (performance.now() - t0) / 1000;
      emit("chapter", { chapter: i, file: basename(fileOf(chapters[i], i)), seconds: result.seconds });
      log(`\r[${numberOf(i)}/${chapters.length}] ${basename(fileOf(chapters[i], i))}  ${fmtTime(result.seconds)}  ` +
        `(${(audio / dt).toFixed(1)}x real time)`.padEnd(40));
      status();
    }
  }));
  emit("done", { seconds: audio, failed, elapsed: (performance.now() - t0) / 1000 });
  log(`\rdone: ${fmtTime(audio)} of audio in ${fmtTime((performance.now() - t0) / 1000)} -> ${outDir}`.padEnd(60));
  if (failed) {
    log(`${failed} chapter(s) failed: run the same command again to make them`);
    process.exitCode = 1;
  }
}

// ---- a worker process: one chapter -> one file; progress as JSON lines on stdout ------------------------------------
async function worker(i) {
  const { createNodeTTS } = await import("../core/node.js");
  const c = chapters[i];
  const file = fileOf(c, i);
  const tmp = `${file}.part`;
  const tts = await createNodeTTS({ sessionOptions: { intraOpNumThreads: Number(opt.threads ?? 1) } });
  tts.onWarning = (w) => process.stderr.write(`\n  [${numberOf(i)}] warning: ${w}\n`);
  const sink = format === "mp3" ? mp3Sink(tmp, { title: c.title || name, track: i + 1 }) : await wavSink(tmp);
  const paraGap = new Int16Array(Math.round(SAMPLE_RATE * 0.35));
  const headingGap = new Int16Array(Math.round(SAMPLE_RATE * 1.2));
  let samples = 0;
  let chars = 0;
  try {
    for (const [j, p] of c.paragraphs.entries()) {
      for await (const chunk of tts.synth(p, { voice: narrator, speed })) {
        await sink.write(toInt16(chunk.pcm));
        samples += chunk.pcm.length;
      }
      const gap = j === 0 && c.heading ? headingGap : paraGap;
      await sink.write(gap);
      samples += gap.length;
      chars += p.length;
      console.log(JSON.stringify({ chars }));
    }
    await sink.close();
  } catch (e) {
    await sink.close().catch(() => {});
    await rm(tmp, { force: true });
    throw e;
  }
  await rename(tmp, file);
  console.log(JSON.stringify({ seconds: samples / SAMPLE_RATE }));
}

function exists(p) { return access(p).then(() => true, () => false); }

// ---- audio sinks: a WAV file written as it goes, or ffmpeg making an MP3 ----------------------------------------
async function wavSink(path) {
  const f = await open(path, "w");
  let bytes = 0;
  await f.write(Buffer.alloc(44));
  return {
    write: async (pcm16) => { await f.write(Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)); bytes += pcm16.byteLength; },
    close: async () => {
      const h = Buffer.alloc(44);
      h.write("RIFF", 0); h.writeUInt32LE(36 + bytes, 4); h.write("WAVE", 8); h.write("fmt ", 12);
      h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(SAMPLE_RATE, 24);
      h.writeUInt32LE(SAMPLE_RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36);
      h.writeUInt32LE(bytes, 40);
      await f.write(h, 0, 44, 0);
      await f.close();
    },
  };
}

function mp3Sink(path, { title, track }) {
  const ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "s16le", "-ar", String(SAMPLE_RATE),
    "-ac", "1", "-i", "pipe:0", "-c:a", "libmp3lame", "-b:a", opt.bitrate, "-metadata", `title=${title}`,
    "-metadata", `album=${name}`, "-metadata", `track=${track}`, "-f", "mp3", path], { stdio: ["pipe", "ignore", "inherit"] });
  const done = once(ff, "exit");
  return {
    write: async (pcm16) => {
      if (!ff.stdin.write(Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength))) await once(ff.stdin, "drain");
    },
    close: async () => {
      ff.stdin.end();
      const [code] = await done;
      if (code !== 0) throw new Error(`ffmpeg exited with ${code}`);
    },
  };
}
