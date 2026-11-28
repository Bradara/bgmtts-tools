// Render extensions/shared/icons/icon.svg to PNG (16, 32, 48, 128) with headless Chrome.
//   node scripts/make_icons.mjs
import { readFile, writeFile } from "node:fs/promises";
import puppeteer from "puppeteer-core";

const dir = new URL("../extensions/shared/icons/", import.meta.url);
const svg = await readFile(new URL("icon.svg", dir), "utf8");
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true,
});
try {
  const page = await browser.newPage();
  for (const size of [16, 32, 48, 128]) {
    await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
    const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
    await writeFile(new URL(`icon-${size}.png`, dir), png);
    console.log(`icon-${size}.png`);
  }
} finally {
  await browser.close();
}
