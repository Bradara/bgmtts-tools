// Stress models ("речник"): small is shipped with the package; base and large are downloaded on request from the
// bgmtts model repository (pinned revision, checked by size and SHA-256) and kept in the Cache API of the origin
// (the extension), where core/worker.js finds them. Works in pages and workers.

const REV = "0bc570f9fd43ba1844fdce72d5249c2b53450fe5"; // monydochev/bgmtts
const CACHE = "bgmtts-models-v1";

export const STRESS_MODELS = {
  small: { file: "stress_small.onnx", bytes: 18430612, builtin: true },
  base: { file: "stress_base.onnx", bytes: 100648995,
    sha256: "bc64b1a562d969001268b67d5cbd6812ed598224fe4e0251e8806848978040ec" },
  large: { file: "stress_large.onnx", bytes: 238771785,
    sha256: "337e276760547d82a21e9772339b8966ddf97a872d89b94c966839a61d962c60" },
};

export const stressModelName = (name) => (name in STRESS_MODELS ? name : "small");
export const modelUrl = (name) => `https://huggingface.co/monydochev/bgmtts/resolve/${REV}/${STRESS_MODELS[name].file}`;

async function cached(name) {
  if (!globalThis.caches) return null;
  const r = await (await caches.open(CACHE)).match(modelUrl(name));
  return r && Number(r.headers.get("content-length")) === STRESS_MODELS[name].bytes ? r : null;
}

/** Is the model usable here? (small: always) */
export async function isInstalled(name) {
  const m = STRESS_MODELS[name];
  if (!m) return false;
  return m.builtin || !!(await cached(name));
}

/** The downloaded model's bytes, or null. */
export async function loadInstalled(name) {
  const r = await cached(name);
  return r ? new Uint8Array(await r.arrayBuffer()) : null;
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Download, verify and store a model. onProgress(loaded, total, phase: "download"|"verify"). */
export async function downloadModel(name, { onProgress = () => {}, signal } = {}) {
  const m = STRESS_MODELS[name];
  if (!m || m.builtin) throw new Error(`unknown model ${name}`);
  const res = await fetch(modelUrl(name), { signal, cache: "no-store", credentials: "omit" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = new Uint8Array(m.bytes);
  let loaded = 0;
  const reader = res.body.getReader();
  let last = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.length > m.bytes) throw new Error("the file is larger than expected");
    buf.set(value, loaded);
    loaded += value.length;
    const now = Date.now();
    if (now - last > 200) { last = now; onProgress(loaded, m.bytes, "download"); }
  }
  if (loaded !== m.bytes) throw new Error(`incomplete download (${loaded} of ${m.bytes} bytes)`);
  onProgress(loaded, m.bytes, "verify");
  const sum = hex(await crypto.subtle.digest("SHA-256", buf));
  if (sum !== m.sha256) throw new Error("checksum mismatch");
  const cache = await caches.open(CACHE);
  await cache.put(modelUrl(name), new Response(buf, {
    headers: { "content-type": "application/octet-stream", "content-length": String(m.bytes) },
  }));
}

export async function removeModel(name) {
  if (!globalThis.caches || STRESS_MODELS[name]?.builtin) return;
  await (await caches.open(CACHE)).delete(modelUrl(name));
}

/** {small: true, base: bool, large: bool} */
export async function installedModels() {
  const out = {};
  for (const name of Object.keys(STRESS_MODELS)) out[name] = await isInstalled(name);
  return out;
}
