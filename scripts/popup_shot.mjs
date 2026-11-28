// Screenshot of the Chrome popup while it reads a sample text: node scripts/popup_shot.mjs [out.png] [fontPx]
import puppeteer from "puppeteer-core";
import { fileURLToPath } from "node:url";

const out = process.argv[2] || "build/popup.png";
const font = Number(process.argv[3] || 14);
const dist = fileURLToPath(new URL("../dist/chrome/", import.meta.url));
const browser = await puppeteer.launch({
  headless: true, executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", enableExtensions: true, pipe: true,
  args: ["--autoplay-policy=no-user-gesture-required"],
});
try {
  const id = await browser.installExtension(dist);
  const page = await browser.newPage();
  await page.setViewport({ width: 400, height: 600 });
  await page.goto(`chrome-extension://${id}/popup.html`);
  await page.waitForFunction(() => globalThis.__bgm);
  await page.evaluate((px) => chrome.storage.local.set({ fontSize: px }), font);
  await page.reload();
  await page.waitForFunction(() => globalThis.__bgm);
  await page.evaluate(() => globalThis.__bgm.speak(
    "Имало едно време една малка лисица, която живеела в гората до селото. Всяка сутрин тя излизала да търси храна.\n" +
    "Един ден срещнала стар заек, който ѝ разказал за градината на дядо Иван, пълна с моркови и зеле. Лисицата решила да отиде там.\n" +
    "По пътя тя видяла река. Водата била студена и бърза, но лисицата не се уплашила."));
  await page.waitForFunction(() => globalThis.__bgm.view().cur >= 1, { timeout: 60000 });
  await new Promise((r) => setTimeout(r, 400));
  await page.screenshot({ path: out, fullPage: true });
  await page.evaluate(() => globalThis.__bgm.call("stop"));
  console.log(out);
} finally {
  await browser.close();
}
