// Headless check of core/ in a real browser (onnxruntime-web WASM): load build/web/core/test.html, wait for the
// models, synthesize a few sentences and print timing.
//   node scripts/browser_check.mjs [--chrome=path] [--firefox[=path]]   (server: npm run serve)
import puppeteer from "puppeteer-core";

const arg = (k) => {
  const a = process.argv.find((x) => x.startsWith(`--${k}=`));
  return a && a.slice(k.length + 3);
};
const firefox = process.argv.some((a) => a.startsWith("--firefox"));
const executablePath = firefox
  ? arg("firefox") || "C:/Program Files/Mozilla Firefox/firefox.exe"
  : arg("chrome") || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const url = arg("url") || "http://127.0.0.1:8765/core/test.html";

const browser = await puppeteer.launch({ browser: firefox ? "firefox" : "chrome", executablePath, headless: true });
try {
  const page = await browser.newPage();
  page.on("console", (m) => m.type() === "error" && console.log("console.error:", m.text()));
  page.on("pageerror", (e) => console.log("pageerror:", e.message));
  const t0 = Date.now();
  await page.goto(url);
  await page.waitForFunction(() => window.__bgmReady || window.__bgmError, { timeout: 120000 });
  const err = await page.evaluate(() => window.__bgmError);
  if (err) throw new Error(err);
  const info = await page.evaluate(() => ({ ...window.__bgmReady, isolated: self.crossOriginIsolated }));
  console.log(`${firefox ? "Firefox" : "Chrome"}: ready in ${((Date.now() - t0) / 1000).toFixed(1)} s`, info);
  for (const text of ["Здравейте!", "Днес е 28 ноември 2026 г. Времето е хубаво и слънчево.",
    "[жена] Добро утро! Какво ще желаете днес? [мъж] Едно голямо кафе с мляко, моля."]) {
    const r = await page.evaluate((t) => window.__bgmTest(t), text);
    const audio = r.samples / 24000;
    console.log(`  ${audio.toFixed(2)} s audio in ${r.secs.toFixed(2)} s (${(audio / r.secs).toFixed(1)}x)  ${text}`);
    if (r.samples < 12000) throw new Error("too little audio");
  }
  console.log("OK");
} finally {
  await browser.close();
}
