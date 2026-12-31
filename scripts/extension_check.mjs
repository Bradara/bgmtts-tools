// Load the built extension into Chrome or Firefox (headless) and exercise it through its popup page:
// model loading, synthesis speed, speaking with events, pause/resume, and (Chrome) the ttsEngine voices
// as seen by an ordinary web page through speechSynthesis.
//   node extensions/build.mjs && node scripts/extension_check.mjs [--firefox | --android] [--headful]
//   --android: desktop Firefox with the APIs that Firefox for Android lacks (contextMenus, commands) taken away
// FIREFOX_PATH / CHROME_PATH override the browser's location.
import puppeteer from "puppeteer-core";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { cp, appendFile, readFile, rm, writeFile } from "node:fs/promises";
import { extractText } from "../extensions/shared/api.js";

const android = process.argv.includes("--android");
const firefox = android || process.argv.includes("--firefox");
const windows = process.platform === "win32";
const FIREFOX = process.env.FIREFOX_PATH || (windows ? "C:/Program Files/Mozilla Firefox/firefox.exe" : "/usr/bin/firefox");
const CHROME = process.env.CHROME_PATH || (windows ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "/usr/bin/google-chrome");
const headless = !process.argv.includes("--headful");
let dist = fileURLToPath(new URL(`../dist/${firefox ? "firefox" : "chrome"}/`, import.meta.url));
if (firefox) {
  // WebDriver BiDi may not navigate to moz-extension:// pages, so a test copy opens its own popup in a tab
  const copy = fileURLToPath(new URL("../build/firefox-test/", import.meta.url));
  await rm(copy, { recursive: true, force: true });
  await cp(dist, copy, { recursive: true });
  await appendFile(`${copy}background.js`, '\nbrowser.tabs.create({ url: browser.runtime.getURL("popup.html") });\n');
  if (android) {
    const manifest = JSON.parse(await readFile(`${copy}manifest.json`, "utf8"));
    delete manifest.commands;
    // host access stands in for activeTab, which only a real click on the button grants
    manifest.permissions = manifest.permissions.filter((p) => p !== "contextMenus").concat("http://127.0.0.1/*");
    await writeFile(`${copy}manifest.json`, JSON.stringify(manifest));
  }
  dist = copy;
}

const browser = await puppeteer.launch(firefox
  ? {
    browser: "firefox", headless, executablePath: FIREFOX,
    extraPrefsFirefox: { "media.autoplay.default": 0 },
    // extension pages are privileged; WebDriver BiDi may script them only with this variable
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
  }
  : {
    headless, executablePath: CHROME, enableExtensions: true, pipe: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });

let failed = false;
const check = (ok, msg) => { console.log(`${ok ? "  ok  " : "  FAIL"} ${msg}`); if (!ok) failed = true; };

try {
  browser.on("targetcreated", async (t) => {
    if (!/offscreen|background/.test(t.url())) return;
    try {
      const p = await t.asPage();
      p.on("console", (m) => (m.type() === "error" || m.type() === "warn") && console.log(`  [${t.url().split("/").pop()}] ${m.text()}`));
      p.on("pageerror", (e) => console.log(`  [${t.url().split("/").pop()}] pageerror: ${e.message}`));
    } catch { /* not a page */ }
  });
  const id = await browser.installExtension(dist);
  console.log(`${firefox ? "Firefox" : "Chrome"} ${await browser.version()} — extension ${id}`);
  let page;
  if (firefox) {
    // BiDi reports the extension tab as about:blank, so look inside each tab
    for (let i = 0; i < 100 && !page; i++) {
      for (const p of await browser.pages()) {
        const href = await p.evaluate(() => location.href).catch(() => "");
        if (href.startsWith("moz-extension://") && href.endsWith("popup.html")) page = p;
      }
      if (!page) await new Promise((r) => setTimeout(r, 200));
    }
    if (!page) throw new Error("the extension did not open its test tab");
  } else {
    page = await browser.newPage();
    await page.goto(`chrome-extension://${id}/popup.html`);
  }
  page.on("pageerror", (e) => console.log("pageerror:", e.message));
  await page.waitForFunction(() => globalThis.__bgm, { timeout: 20000 });

  const t0 = Date.now();
  const st = await page.evaluate(() => globalThis.__bgm.call("preload"));
  if (!st?.loaded) console.log("  preload ->", JSON.stringify(st));
  check(st?.loaded, `models loaded in ${((Date.now() - t0) / 1000).toFixed(1)} s, threads ${st?.threads}`);

  const r = await page.evaluate(() => globalThis.__bgm.call("synthTest", { text: "Днес е 28 ноември 2026 г. Времето е хубаво и слънчево." }));
  if (!r?.samples) { console.log("  synthTest ->", JSON.stringify(r)); throw new Error("synthTest failed"); }
  check(r?.samples > 24000, `synthTest: ${(r.samples / 24000).toFixed(2)} s audio in ${r.secs.toFixed(2)} s (${(r.samples / 24000 / r.secs).toFixed(1)}x), isolated=${r.isolated}`);

  // speak + events + pause/resume
  const run = await page.evaluate(() => new Promise((resolve) => {
    const api = globalThis.browser ?? globalThis.chrome;
    const t0 = performance.now();
    const events = [];
    let paused = false;
    let sentencesWhilePaused = 0;
    // never an async listener: Chrome takes its Promise as the answer to every message (also to the player's)
    api.runtime.onMessage.addListener((m) => { on(m); });
    const on = async (m) => {
      if (m?.target !== "event" || m.type !== "utt") return;
      events.push(m.event);
      if (m.event === "start") globalThis.__firstSound = (performance.now() - t0) / 1000;
      if (paused && m.event === "sentence") sentencesWhilePaused++;
      if (m.event === "sentence" && m.index === 0 && !paused) {
        paused = true;
        await globalThis.__bgm.call("pause");
        const st = await globalThis.__bgm.call("getState");
        setTimeout(async () => { paused = false; events.push(`state:${st.state}`); await globalThis.__bgm.call("resume"); }, 1500);
      }
      if (m.event === "end" || m.event === "error") {
        resolve({ events, sentencesWhilePaused, secs: (performance.now() - t0) / 1000, first: globalThis.__firstSound, message: m.message });
      }
    };
    globalThis.__bgm.speak("Добър ден, това е проверка на разширението, което чете на български език. Второто изречение идва след паузата. А третото е последно.");
  }));
  check(run.events[0] === "start" && run.events.at(-1) === "end", `speak events: ${run.events.join(" ")} (first sound ${run.first?.toFixed(2)} s, total ${run.secs.toFixed(1)} s)${run.message ? " " + run.message : ""}`);
  check(run.events.includes("state:paused") && run.sentencesWhilePaused === 0, "pause holds the next sentence");

  // the popup shows the text being read as sentences; a click on one reads from there
  const view = await page.evaluate(() => new Promise((resolve) => {
    const api = globalThis.browser ?? globalThis.chrome;
    const text = "Първото изречение е тук.\nВторият абзац започва така. Третото изречение е в него.\nЧетвъртият абзац е последен.";
    let seeked = false;
    const listener = (m) => { on(m); }; // not async (see above)
    const done = (r) => { api.runtime.onMessage.removeListener(listener); resolve(r); };
    const on = async (m) => {
      if (m?.target !== "event" || m.type !== "utt" || m.event !== "sentence") return;
      if (!seeked) {
        seeked = true;
        await new Promise((r) => setTimeout(r, 300)); // let the popup fetch the new document
        const v = globalThis.__bgm.view();
        globalThis.__bgm.seek(2);
        globalThis.__view = v;
      } else if (m.pos != null) {
        const v = globalThis.__bgm.view();
        await globalThis.__bgm.call("stop");
        done({ before: globalThis.__view, after: v, pos: m.pos, expect: text.indexOf("Третото") });
      }
    };
    api.runtime.onMessage.addListener(listener);
    globalThis.__bgm.speak(text);
    setTimeout(() => done({ timeout: true }), 60000);
  }));
  check(!view.timeout && view.before.units === 4 && !view.before.editing && view.pos === view.expect && view.after.cur === 2,
    `popup view: ${JSON.stringify(view)}`);

  if (android) {
    const missing = await page.evaluate(() => !browser.contextMenus && !browser.commands);
    check(missing, "contextMenus and commands are absent, as in Firefox for Android");
    const server = createServer((_q, res) => res.setHeader("content-type", "text/html; charset=utf-8")
      .end("<title>t</title><article><p>Това е текст от страница. Тя се чете на глас.</p></article>"));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const web = await browser.newPage();
    await web.goto(`http://127.0.0.1:${server.address().port}/`);
    const read = await page.evaluate(() => new Promise((resolve) => {
      const events = [];
      const listener = (m) => {
        if (m?.target !== "event" || m.type !== "utt") return;
        events.push(m.event);
        if (m.event === "end" || m.event === "error") { browser.runtime.onMessage.removeListener(listener); resolve({ events, text: m.message }); }
      };
      browser.runtime.onMessage.addListener(listener);
      browser.tabs.query({ url: "http://127.0.0.1/*" })
        .then(([tab]) => globalThis.__bgm.call("readTab", { tab, mode: "page" }))
        .then((r) => { if (!r?.ok) resolve({ events, error: r }); });
    }));
    const doc = await page.evaluate(() => globalThis.__bgm.call("getDoc"));
    check(read.events[0] === "start" && read.events.at(-1) === "end" && doc.text.startsWith("Това е текст"),
      `reads a page from the popup: ${JSON.stringify(read)}`);
    await web.close();
    server.close();
  }

  // the "read page" extraction on a sample page (the extension injects the same function with activeTab)
  const sample = await browser.newPage();
  await sample.setContent(`<meta charset=utf-8><nav>Начало | Новини | Контакти</nav><article><h1>Заглавие</h1>
    <p>${"Първият абзац на статията е достатъчно дълъг, за да бъде избран като основен текст. ".repeat(6)}</p>
    <p>Вторият абзац.</p></article><footer>© 2026</footer>`);
  const extracted = await sample.evaluate(`(${extractText})("page")`);
  check(extracted.startsWith("Заглавие\nПървият") && extracted.endsWith("Вторият абзац.") && !extracted.includes("Новини"),
    `extractText(page): ${extracted.length} chars, main content only`);
  await sample.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector("h1")); getSelection().addRange(r); });
  check(await sample.evaluate(`(${extractText})("selection")`) === "Заглавие", "extractText(selection) prefers the selection");
  await sample.close();

  if (!firefox) {
    // the ttsEngine voices, as an ordinary web page sees them
    const web = await browser.newPage();
    await web.goto("data:text/html,<meta charset=utf-8><p>bgmtts</p>");
    const voices = await web.evaluate(() => new Promise((res) => {
      const get = () => speechSynthesis.getVoices().filter((v) => v.name.startsWith("BGMTTS")).map((v) => `${v.name} (${v.lang})`);
      if (get().length) return res(get());
      speechSynthesis.onvoiceschanged = () => res(get());
      setTimeout(() => res(get()), 3000);
    }));
    check(voices.length === 5, `speechSynthesis voices: ${voices.join(", ") || "none"}`);
    for (const name of voices.length ? ["BGMTTS Симеон 2", "BGMTTS Симона 3"] : []) {
      const spoken = await web.evaluate((name) => new Promise((res) => {
        const u = new SpeechSynthesisUtterance("Добър ден, това е гласът на разширението.");
        u.voice = speechSynthesis.getVoices().find((v) => v.name === name);
        const ev = [];
        const t0 = performance.now();
        u.onstart = () => ev.push("start");
        u.onend = () => { ev.push("end"); res({ ev, secs: (performance.now() - t0) / 1000 }); };
        u.onerror = (e) => { ev.push(`error:${e.error}`); res({ ev, secs: 0 }); };
        speechSynthesis.speak(u);
        setTimeout(() => res({ ev, secs: -1 }), 30000);
      }), name);
      check(spoken.ev.join(" ") === "start end", `web page speechSynthesis.speak with "${name}": ${spoken.ev.join(" ")} (${spoken.secs.toFixed(1)} s)`);
    }
  }
} finally {
  await browser.close();
}
console.log(failed ? "FAILED" : "OK");
process.exit(failed ? 1 : 0);
