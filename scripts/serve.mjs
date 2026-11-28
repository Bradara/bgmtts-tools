// Minimal static server for build/web with cross-origin isolation (WASM threads need SharedArrayBuffer).
//   node scripts/serve.mjs [dir=build/web] [port=8765]
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";

const root = resolve(process.argv[2] || "build/web");
const port = Number(process.argv[3] || 8765);
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".wasm": "application/wasm", ".onnx": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8", ".css": "text/css",
};

createServer(async (req, res) => {
  try {
    const rel = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^[\\/]+/, "");
    let f = resolve(join(root, rel));
    if (f !== root && !f.startsWith(root + sep)) throw new Error("outside root");
    if ((await stat(f)).isDirectory()) f = join(f, "index.html");
    const body = await readFile(f);
    res.writeHead(200, {
      "Content-Type": MIME[extname(f)] || "application/octet-stream",
      ...(process.env.NO_ISOLATION ? {} : { "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp" }),
      "Cache-Control": "no-store",
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/core/test.html  (root ${root})`));
