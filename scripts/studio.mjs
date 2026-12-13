// Audiobook studio: a local web page to load a book, check and correct its voices, listen to paragraphs and make the
// MP3 files (with scripts/audiobook.mjs).
//
//   node scripts/studio.mjs [--port 8770] [--out out] [--no-open]
//
// Only for this computer: it listens on 127.0.0.1. Projects are kept in <out>/<name>/ (studio.json, <name>.tagged.txt
// and the audio files), the same folder the command line script writes to.
import { createServer } from "node:http";
import { readFile, writeFile, mkdir, readdir, stat, rm } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { join, resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { encodeWav, splitVoices, voiceName, VOICES } from "../core/engine.js";
import { splitChapters, voiceParagraphs, joinTagged } from "./dialogue.mjs";

const { values: opt } = parseArgs({
  options: { port: { type: "string", default: "8770" }, out: { type: "string", default: "out" }, "no-open": { type: "boolean" } },
});
const HERE = fileURLToPath(new URL(".", import.meta.url));
const WEB = join(HERE, "studio");
const OUT = resolve(opt.out);
const AUDIOBOOK = join(HERE, "audiobook.mjs");
const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const TAG_LINE = /^\s*\[\s*(?:жена|мъж|женски|мъжки|симона|симеон|woman|man)\s?\d?\s*\]/imu;

// ---- helpers --------------------------------------------------------------------------------------------------------
/** A project name that is safe as a folder name. */
function projectName(s) {
  const n = String(s ?? "").replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "").slice(0, 80);
  if (!n) throw httpError(400, "missing project name");
  return n;
}
const projectDir = (name) => join(OUT, projectName(name));
function httpError(code, msg) { return Object.assign(new Error(msg), { code }); }
async function body(req, limit = 64 << 20) {
  const parts = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw httpError(413, "too large");
    parts.push(c);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
}
function send(res, code, data, type = "application/json; charset=utf-8") {
  const buf = Buffer.isBuffer(data) || data instanceof Uint8Array ? data : Buffer.from(typeof data === "string" ? data : JSON.stringify(data));
  res.writeHead(code, { "content-type": type, "content-length": buf.length, "cache-control": "no-store" });
  res.end(buf);
}
const chapterRe = (s) => (s ? new RegExp(s, "iu") : undefined);

/** Text -> chapters with their parts and voices. Text with voice tags at line starts is read as tagged. */
function parse({ text, mode = "auto", narrator = "man", dialogue = ["woman"], chapters: re, oneFile = false }) {
  const tagged = mode === "tagged" || (mode === "auto" && TAG_LINE.test(text));
  const chs = splitChapters(String(text ?? ""), { one: oneFile, re: chapterRe(re) });
  for (const c of chs) {
    c.paragraphs = tagged ? c.paragraphs.map((p) => splitVoices(p, narrator)) : voiceParagraphs(c.paragraphs, { narrator, dialogue });
  }
  return { tagged, chapters: chs };
}

/** The project's chapters -> the tagged text audiobook.mjs reads. */
const taggedText = (chapters) => chapters.map((c) => c.paragraphs.filter((p) => p.length).map(joinTagged).join("\n")).join("\n\n") + "\n";

/** Audio files of a project: {chapter index: file name}. */
async function audioFiles(name, count) {
  const dir = projectDir(name);
  const files = await readdir(dir).catch(() => []);
  const out = {};
  for (const f of files.filter((f) => /\.(mp3|wav)$/i.test(f)).sort((a, b) => (extname(a) === ".mp3" ? -1 : 1) - (extname(b) === ".mp3" ? -1 : 1))) {
    const m = /^(\d+) /.exec(f);
    const i = m ? Number(m[1]) - 1 : (count === 1 && f.replace(/\.(mp3|wav)$/i, "") === projectName(name) ? 0 : -1);
    if (i >= 0 && !(i in out)) out[i] = f;
  }
  return out;
}

// ---- paragraph preview: one TTS in this process, one request at a time -------------------------------------------------
let ttsPromise = null;
let previewChain = Promise.resolve();
function preview(parts, speed) {
  ttsPromise ??= import("../core/node.js").then(({ createNodeTTS }) => createNodeTTS({ sessionOptions: { intraOpNumThreads: 4 } }));
  const run = previewChain.then(async () => {
    const tts = await ttsPromise;
    const text = joinTagged(parts.map((p) => ({ voice: voiceName(p.voice), text: String(p.text) })));
    return encodeWav(await tts.synthAll(text, { speed }));
  });
  previewChain = run.catch(() => {});
  return run;
}

// ---- making the audio: one audiobook.mjs run at a time, its events sent to the pages (server-sent events) -------------
const listeners = new Set();
let job = null;
function broadcast(m) {
  const line = `data: ${JSON.stringify(m)}\n\n`;
  for (const res of listeners) res.write(line);
}

async function render({ name, only, speed = 1, format, bitrate = "64k", chapters: re, oneFile }) {
  if (job) throw httpError(409, "a recording is already running");
  const dir = projectDir(name);
  const input = join(dir, `${projectName(name)}.tagged.txt`);
  const args = [AUDIOBOOK, input, "--tagged", "--out", dir, "--force", "--progress", "json", "--speed", String(speed),
    "--bitrate", String(bitrate), "--format", format ?? (HAS_FFMPEG ? "mp3" : "wav")];
  if (only?.length) args.push("--only", only.map((i) => i + 1).join(","));
  if (oneFile) args.push("--one-file");
  else if (re) args.push("--chapters", re);
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  job = { name: projectName(name), child, cancelled: false };
  broadcast({ event: "job", name: job.name, only });
  createInterface({ input: child.stderr }).on("line", (l) => l.trim() && broadcast({ event: "log", text: l }));
  (async () => {
    for await (const line of createInterface({ input: child.stdout })) {
      try { broadcast({ ...JSON.parse(line), name: job.name }); } catch { broadcast({ event: "log", text: line }); }
    }
  })();
  child.on("exit", async (code) => {
    const j = job;
    job = null;
    if (j.cancelled) {
      for (const f of await readdir(dir).catch(() => [])) if (f.endsWith(".part")) await rm(join(dir, f), { force: true });
    }
    broadcast({ event: "exit", name: j.name, code, cancelled: j.cancelled });
  });
}

function cancel() {
  if (!job) return false;
  job.cancelled = true;
  // the chapters are made in child processes of the child: stop the whole tree
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(job.child.pid), "/T", "/F"], { stdio: "ignore" });
  else job.child.kill("SIGTERM");
  return true;
}

// ---- routes -------------------------------------------------------------------------------------------------------------
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".svg": "image/svg+xml" };

async function serveFile(req, res, path) {
  const st = await stat(path).catch(() => null);
  if (!st?.isFile()) return send(res, 404, { error: "not found" });
  const type = TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range) {
    const start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    res.writeHead(206, { "content-type": type, "content-length": end - start + 1, "accept-ranges": "bytes",
      "content-range": `bytes ${start}-${end}/${st.size}`, "cache-control": "no-store" });
    return createReadStream(path, { start, end }).pipe(res);
  }
  res.writeHead(200, { "content-type": type, "content-length": st.size, "accept-ranges": "bytes", "cache-control": "no-store" });
  createReadStream(path).pipe(res);
}

/** path inside root, or null */
function inside(root, rel) {
  const p = resolve(root, rel);
  return p.startsWith(resolve(root) + sep) ? p : null;
}

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  const path = decodeURIComponent(url.pathname);
  const m = req.method;

  if (m === "GET" && path === "/api/info") return send(res, 200, { voices: VOICES, ffmpeg: HAS_FFMPEG, out: OUT, job: job?.name ?? null });
  if (m === "POST" && path === "/api/parse") return send(res, 200, parse(await body(req)));
  if (m === "POST" && path === "/api/preview") {
    const b = await body(req);
    return send(res, 200, await preview(b.parts ?? [], Number(b.speed ?? 1)), "audio/wav");
  }
  if (m === "GET" && path === "/api/projects") {
    const names = [];
    for (const d of await readdir(OUT, { withFileTypes: true }).catch(() => [])) {
      if (d.isDirectory()) {
        const st = await stat(join(OUT, d.name, "studio.json")).catch(() => null);
        if (st) names.push({ name: d.name, mtime: st.mtimeMs });
      }
    }
    return send(res, 200, names.sort((a, b) => b.mtime - a.mtime));
  }
  if (m === "GET" && path === "/api/project") {
    const name = projectName(url.searchParams.get("name"));
    const p = JSON.parse(await readFile(join(projectDir(name), "studio.json"), "utf8"));
    return send(res, 200, { ...p, files: await audioFiles(name, p.chapters.length) });
  }
  if (m === "GET" && path === "/api/files") {
    const name = projectName(url.searchParams.get("name"));
    return send(res, 200, await audioFiles(name, Number(url.searchParams.get("count") ?? 0)));
  }
  if (m === "POST" && path === "/api/save") {
    const p = await body(req);
    const name = projectName(p.name);
    const dir = projectDir(name);
    await mkdir(dir, { recursive: true });
    const text = taggedText(p.chapters);
    // audiobook.mjs splits the tagged text into chapters again: they must come out the same
    const again = splitChapters(text, { one: p.options?.oneFile, re: chapterRe(p.options?.chapters) });
    const want = p.chapters.filter((c) => c.paragraphs.some((x) => x.length)).length;
    await writeFile(join(dir, "studio.json"), JSON.stringify({ ...p, name, saved: Date.now() }));
    await writeFile(join(dir, `${name}.tagged.txt`), text);
    return send(res, 200, { ok: true, name, chapters: again.length, warning: again.length === want ? null :
      `the tagged text splits into ${again.length} chapters, not ${want}: did a paragraph become a heading?` });
  }
  if (m === "POST" && path === "/api/render") {
    await render(await body(req));
    return send(res, 202, { ok: true });
  }
  if (m === "POST" && path === "/api/cancel") return send(res, 200, { ok: cancel() });
  if (m === "GET" && path === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify({ event: "hello", job: job?.name ?? null })}\n\n`);
    listeners.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 20000);
    req.on("close", () => { listeners.delete(res); clearInterval(ping); });
    return;
  }
  if (m === "GET" && path.startsWith("/files/")) {
    const [, , name, ...rest] = path.split("/");
    const p = inside(projectDir(name), rest.join("/"));
    return p ? serveFile(req, res, p) : send(res, 404, { error: "not found" });
  }
  if (m === "GET") {
    const p = inside(WEB, path === "/" ? "index.html" : path.slice(1));
    return p ? serveFile(req, res, p) : send(res, 404, { error: "not found" });
  }
  send(res, 405, { error: "method not allowed" });
}

const server = createServer((req, res) => {
  // pages of other sites must not reach this server (they could make files or start long jobs)
  const origin = req.headers.origin;
  const host = req.headers.host ?? "";
  if ((origin && new URL(origin).host !== host) || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(res, 403, { error: "forbidden" });
  handle(req, res).catch((e) => {
    if (e.code !== 404 && !(e.code >= 400 && e.code < 500) && e.code !== "ENOENT") console.error(e);
    if (!res.headersSent) send(res, e.code === "ENOENT" ? 404 : (Number.isInteger(e.code) ? e.code : 500), { error: e.message });
  });
});
server.listen(Number(opt.port), "127.0.0.1", () => {
  const url = `http://127.0.0.1:${opt.port}/`;
  console.log(`BGMTTS studio: ${url}  (projects in ${OUT}; Ctrl+C stops)`);
  if (!opt["no-open"]) {
    const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true }).unref();
  }
});
