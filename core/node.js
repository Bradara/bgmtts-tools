// Node helpers for core/engine.js (development, tests, CLI). Not used by the extensions.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as ort from "onnxruntime-node";
import { BgmTTS } from "./engine.js";

export const fsLoader = (dir) => async (name) => new Uint8Array(await readFile(join(dir, name)));

/** BgmTTS with onnxruntime-node, reading files from `dir` (default build/assets). */
export function createNodeTTS({ dir = new URL("../build/assets/", import.meta.url).pathname.replace(/^\/(\w:)/, "$1"), ...opts } = {}) {
  return BgmTTS.create({ ort, load: fsLoader(dir), ...opts });
}
