// Small cross-browser layer: Firefox has promise-based `browser.*`, Chrome MV3 has promise-based `chrome.*`.
export const api = globalThis.browser ?? globalThis.chrome;

export const DEFAULTS = { voice: "woman", speed: 1.0, volume: 1.0, fontSize: 14, stressModel: "small" };
export const MAX_TEXT = 200000; // characters read in one go (~3 hours of speech)

export async function getSettings() {
  return { ...DEFAULTS, ...(await api.storage.local.get(Object.keys(DEFAULTS))) };
}

export const setSettings = (patch) => api.storage.local.set(patch);

/** Send a runtime message and ignore "no receiver" (popup closed, etc.). */
export async function broadcast(msg) {
  try { await api.runtime.sendMessage(msg); } catch { /* nobody listening */ }
}

/** Injected into the page: the selection, or the main text of the page. Must stay self-contained. */
export function extractText(mode) {
  const sel = String(globalThis.getSelection?.() || "").trim();
  if (mode !== "page" && sel) return sel;
  const candidates = [...document.querySelectorAll("article, main, [role=main], #content, .content, .post, .article, .entry-content")];
  let best = null;
  let n = 0;
  for (const el of candidates) {
    const len = (el.innerText || "").length;
    if (len > n) { n = len; best = el; }
  }
  const root = best && n > 400 ? best : document.body;
  return (root?.innerText || "").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

/** Run extractText in a tab (needs activeTab or host permission). */
export async function textFromTab(tabId, mode = "selection") {
  if (api.scripting?.executeScript) {
    const [r] = await api.scripting.executeScript({ target: { tabId }, func: extractText, args: [mode] });
    return r?.result || "";
  }
  const [r] = await api.tabs.executeScript(tabId, { code: `(${extractText})(${JSON.stringify(mode)})` });
  return r || "";
}
