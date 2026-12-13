// Headless check of the audiobook studio: start scripts/studio.mjs, load a short book in Chrome, correct a voice,
// merge and undo, listen to a paragraph, record all chapters and check the files.
//
//   node scripts/studio_check.mjs [--chrome PATH] [--shot out/studio.png]
import puppeteer from "puppeteer-core";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
const executablePath = arg("chrome") || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 8779;
const BOOK = `Есенна вечер

Глава 1
\tБеше късна есен, когато Мария почука на вратата.
\t— Може ли да вляза? — попита тя тихо.
\t— Аз — никога не бих чакал толкова! — Иван се отмести.

Глава 2
\t— Къде беше? — попита Иван.
\t— Далеч — каза Мария.
`;

let failed = 0;
const check = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };

const out = await mkdtemp(join(tmpdir(), "bgmtts-studio-"));
const server = spawn(process.execPath, [fileURLToPath(new URL("studio.mjs", import.meta.url)), "--no-open", "--port", String(PORT), "--out", out],
  { stdio: ["ignore", "pipe", "inherit"] });
for await (const line of createInterface({ input: server.stdout })) if (line.includes("studio:")) break;

const browser = await puppeteer.launch({ executablePath, headless: true, args: ["--autoplay-policy=no-user-gesture-required"] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("response", (r) => r.status() >= 400 && errors.push(`${r.status()} ${r.url()}`));
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForFunction(() => document.querySelectorAll("#narrator option").length === 5);

  await page.evaluate((t) => { document.querySelector("#source").value = t; document.querySelector("#name").value = "проба"; }, BOOK);
  await page.$eval("#name", (e) => e.dispatchEvent(new Event("change")));
  await page.click("#recognize");
  await page.waitForSelector(".chapter");
  const segs = async (c, p) => page.$$eval(`.para[data-c="${c}"][data-p="${p}"] .seg`, (els) => els.map((e) => `${e.className.match(/v-(\w+)/)[1]}:${e.textContent}`));
  check((await page.$$(".chapter")).length === 3, "3 chapters (beginning + 2)");
  check(JSON.stringify(await segs(1, 2)) === JSON.stringify(["woman:Може ли да вляза?", "man:попита тя тихо."]), "replica and author's words");
  check(JSON.stringify(await segs(1, 3)) === JSON.stringify(["woman:Аз — никога не бих чакал толкова!", "man:Иван се отмести."]), "dash inside the replica");

  // a click on a part opens the menu; the third voice for it
  const seg = await page.$('.para[data-c="2"][data-p="1"] .seg[data-s="0"]');
  await seg.click();
  check(await page.$eval("#pop", (e) => !e.hidden), "menu opens on a part");
  await page.click('#popVoices [data-v="man2"]');
  check((await segs(2, 1))[0] === "man2:Къде беше?", "voice set from the menu");
  // keys: Shift+5 sets all speech in the paragraph, M merges, Ctrl+Z undoes
  await (await page.$('.para[data-c="2"][data-p="2"] .seg[data-s="1"]')).click();
  await page.keyboard.press("Escape");
  await page.keyboard.down("Shift"); await page.keyboard.press("Digit5"); await page.keyboard.up("Shift");
  check(JSON.stringify(await segs(2, 2)) === JSON.stringify(["woman3:Далеч", "man:каза Мария."]), "Shift+5: the paragraph's speech in Симона 3");
  await page.keyboard.press("KeyM");
  check(JSON.stringify(await segs(2, 2)) === JSON.stringify(["woman3:Далеч — каза Мария."]), "M merges with the part before");
  await page.keyboard.down("Control"); await page.keyboard.press("KeyZ"); await page.keyboard.up("Control");
  check(JSON.stringify(await segs(2, 2)) === JSON.stringify(["woman3:Далеч", "man:каза Мария."]), "Ctrl+Z undoes");

  // listening to a paragraph
  await page.$eval('.para[data-c="1"][data-p="1"] .play', (b) => b.click());
  await page.waitForFunction(() => document.querySelector("#player").src.startsWith("blob:"), { timeout: 60000 });
  check(true, "paragraph preview plays");

  // recording all chapters
  await page.click("#renderAll");
  await page.waitForFunction(() => [...document.querySelectorAll(".chapter .state")].every((s) => s.classList.contains("done")), { timeout: 180000 });
  const files = (await readdir(join(out, "проба"))).sort();
  check(files.filter((f) => f.endsWith(".mp3") || f.endsWith(".wav")).length === 3, `3 audio files: ${files.join(", ")}`);
  check(files.includes("проба.tagged.txt") && files.includes("studio.json"), "project saved");
  const audio = await page.$$eval(".chapter audio", (a) => a.filter((x) => !x.hidden).length);
  check(audio === 3, "a player per chapter");
  // a change after the recording marks the chapter
  await (await page.$('.para[data-c="1"][data-p="1"] .seg')).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Digit4");
  check(await page.$eval('.chapter[data-c="1"] .state', (s) => s.classList.contains("changed")), "a change after recording is shown");

  const shot = arg("shot");
  if (shot) { await page.screenshot({ path: shot }); console.log(`screenshot -> ${shot}`); }
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
} finally {
  await browser.close();
  server.kill();
  await rm(out, { recursive: true, force: true });
}
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
