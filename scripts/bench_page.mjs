// node scripts/bench_page.mjs <url> [--firefox]  — prints window.__bench from core/bench.html
import puppeteer from "puppeteer-core";
const firefox = process.argv.includes("--firefox");
const url = process.argv[2];
const browser = await puppeteer.launch(firefox
  ? { browser: "firefox", headless: true, executablePath: "C:/Program Files/Mozilla Firefox/firefox.exe" }
  : { headless: true, executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe" });
const page = await browser.newPage();
await page.goto(url);
await page.waitForFunction(() => window.__bench, { timeout: 120000 });
const r = await page.evaluate(() => window.__bench);
console.log(firefox ? "firefox" : "chrome ", Object.entries(r).map(([k, v]) => `${k}=${typeof v === "number" ? Math.round(v) : v}`).join(" "));
await browser.close();
