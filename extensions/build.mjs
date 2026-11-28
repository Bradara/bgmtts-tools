// Build both extensions from extensions/shared + extensions/<browser> + build/web (core, onnxruntime-web, models).
//   python scripts/build_assets.py && node extensions/build.mjs [chrome|firefox]
// Output: dist/chrome/, dist/firefox/ (unpacked) and dist/bgmtts-chrome-<v>.zip, dist/bgmtts-firefox-<v>.xpi
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { deflateRawSync, crc32 } from "node:zlib";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
const EXT = join(ROOT, "extensions");
const WEB = join(ROOT, "build", "web");
const DIST = join(ROOT, "dist");
const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
const targets = process.argv.slice(2).length ? process.argv.slice(2) : ["chrome", "firefox"];

if (!existsSync(join(WEB, "assets", "text.int8.onnx"))) {
  console.error("build/web is missing — run: python scripts/build_assets.py");
  process.exit(1);
}

const ortVersion = JSON.parse(await readFile(join(ROOT, "node_modules", "onnxruntime-web", "package.json"), "utf8")).version;
const ORT_LICENSE = `onnxruntime-web ${ortVersion} — https://github.com/microsoft/onnxruntime

MIT License

Copyright (c) Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

async function files(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await files(p));
    else out.push(p);
  }
  return out;
}

/** Minimal ZIP writer (deflate), enough for extension packages. */
async function zip(dir, outFile) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of (await files(dir)).sort()) {
    const name = Buffer.from(relative(dir, f).split(sep).join("/"));
    const data = await readFile(f);
    const packed = /\.(png|wasm|gz)$/.test(f) ? data : deflateRawSync(data, { level: 9 });
    const method = packed === data ? 0 : 8;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8); local.writeUInt32LE(0x00210000, 10);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, packed);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(method, 10); c.writeUInt32LE(0x00210000, 12); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += local.length + name.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  await writeFile(outFile, Buffer.concat([...parts, cd, end]));
}

for (const target of targets) {
  const out = join(DIST, target);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  // shared code, popup at the root, icons
  await cp(join(EXT, "shared"), join(out, "shared"), { recursive: true, filter: (p) => !/[\\/]icons([\\/]|$)/.test(p) });
  await cp(join(EXT, "shared", "popup.html"), join(out, "popup.html"));
  await mkdir(join(out, "icons"));
  for (const s of [16, 32, 48, 128]) await cp(join(EXT, "shared", "icons", `icon-${s}.png`), join(out, "icons", `icon-${s}.png`));
  // browser-specific files
  for (const f of await readdir(join(EXT, target))) if (f !== "manifest.json") await cp(join(EXT, target, f), join(out, f));
  const manifest = JSON.parse(await readFile(join(EXT, target, "manifest.json"), "utf8"));
  manifest.version = pkg.version;
  await writeFile(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
  // engine, runtime, models + licenses
  await cp(join(WEB, "core"), join(out, "core"), { recursive: true, filter: (p) => !/[\\/](test\.html|bench\.html|node\.js)$/.test(p) });
  await cp(join(WEB, "vendor"), join(out, "vendor"), { recursive: true });
  await cp(join(WEB, "assets"), join(out, "assets"), { recursive: true });
  await cp(join(ROOT, "LICENSE"), join(out, "LICENSE"));
  await writeFile(join(out, "vendor", "ort", "LICENSE.txt"), ORT_LICENSE);

  const pack = join(DIST, `bgmtts-${target}-${pkg.version}.${target === "firefox" ? "xpi" : "zip"}`);
  await zip(out, pack);
  const size = (await files(out)).length;
  console.log(`${target}: ${size} files -> ${relative(ROOT, pack)} (${((await stat(pack)).size / 1e6).toFixed(1)} MB)`);
}
