// Chrome MV3 service worker: context menus, commands, popup messages and the chrome.ttsEngine voices.
// Sound is made in an offscreen document (offscreen.html), because a service worker has no Web Audio.

import { createController } from "./shared/controller.js";

const OFFSCREEN = "offscreen.html";
let creating = null;

async function hasOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return ctx.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  creating = creating || chrome.offscreen.createDocument({
    url: OFFSCREEN,
    // WORKERS keeps the document (and the loaded models) alive between utterances; AUDIO_PLAYBACK alone
    // would close it 30 s after the sound stops.
    reasons: ["WORKERS", "AUDIO_PLAYBACK"],
    justification: "Runs the bgmtts speech model in a Web Worker and plays the synthesized speech.",
  }).finally(() => { creating = null; });
  await creating;
}

// commands that make no sense without a player do not create one
const PASSIVE = new Set(["stop", "pause", "resume", "getState", "getDoc"]);

async function send(m) {
  if (PASSIVE.has(m.cmd) && !(await hasOffscreen())) {
    if (m.cmd === "getState") return { state: "idle", sentence: null, pos: null, docId: 0, loaded: false };
    return m.cmd === "getDoc" ? { docId: 0, text: "" } : undefined;
  }
  await ensureOffscreen();
  // The offscreen document always answers {ok|…, player:true}. Until its module has run, the message either has
  // no receiver or is "answered" with undefined by another extension page (the popup), so retry for a while.
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await chrome.runtime.sendMessage({ ...m, target: "player" });
    } catch (e) {
      if (!/Receiving end does not exist/i.test(e.message)) throw e;
    }
    if (r?.player) {
      if (r.thrown) throw new Error(r.error);
      return r.result;
    }
    if (attempt >= 50) throw new Error("the offscreen player does not answer");
    await new Promise((res) => setTimeout(res, 100));
  }
}

const controller = createController({ send });
controller.listen();
chrome.runtime.onInstalled.addListener(() => controller.installMenus());
chrome.runtime.onStartup.addListener(() => controller.installMenus());

// ---- chrome.ttsEngine: "BGMTTS Симона" / "BGMTTS Симеон" / "… 2" / "Симона 3" for chrome.tts and the Web Speech API -----
let ttsJob = null; // {id, sendTtsEvent, length}
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
/** "BGMTTS Симеон 2" -> "man2", "BGMTTS Симона 3" -> "woman3", "BGMTTS Симона" -> "woman" (no name: Симона). */
const ttsVoice = (name = "") => {
  const man = /симеон|мъж|\bman/i.test(name), n = (/([23])\s*$/.exec(name) || [])[1] || "";
  return man ? (n === "2" ? "man2" : "man") : `woman${n}`;
};

chrome.ttsEngine.onSpeak.addListener(async (utterance, options, sendTtsEvent) => {
  const id = `tts-${Date.now()}`;
  // the controller trims the text: positions are counted from the first non-space character
  ttsJob = { id, sendTtsEvent, length: utterance.length, lead: utterance.length - utterance.trimStart().length };
  const voice = ttsVoice(options.voiceName);
  try {
    const r = await controller.speak(utterance, {
      id, voice, speed: clamp(options.rate ?? 1, 0.5, 2), volume: clamp(options.volume ?? 1, 0, 1),
    });
    if (r && r.ok === false && !r.superseded) sendTtsEvent({ type: "error", errorMessage: r.error || "failed" });
  } catch (e) {
    sendTtsEvent({ type: "error", errorMessage: e.message });
  }
});

chrome.ttsEngine.onStop.addListener(() => {
  ttsJob = null;
  send({ cmd: "stop" });
});
chrome.ttsEngine.onPause?.addListener(() => send({ cmd: "pause" }));
chrome.ttsEngine.onResume?.addListener(() => send({ cmd: "resume" }));

chrome.runtime.onMessage.addListener((m) => {
  if (m?.target !== "event" || m.type !== "utt" || !ttsJob || m.id !== ttsJob.id) return;
  const { sendTtsEvent, length } = ttsJob;
  if (m.event === "start") sendTtsEvent({ type: "start", charIndex: 0 });
  else if (m.event === "sentence" && m.pos != null) sendTtsEvent({ type: "sentence", charIndex: m.pos + ttsJob.lead });
  else if (m.event === "end") { sendTtsEvent({ type: "end", charIndex: length }); ttsJob = null; }
  else if (m.event === "error") { sendTtsEvent({ type: "error", errorMessage: m.message }); ttsJob = null; }
  else if (m.event === "interrupted") ttsJob = null;
});
