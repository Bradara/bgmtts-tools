// The part that makes sound: a BgmClient (Web Worker + Web Audio) plus a little state machine.
// Runs where audio works: the offscreen document in Chrome, the background page in Firefox.
//
// Commands (handlePlayerCommand): speak {id, text, voice, speed, volume, from} · stop · pause · resume ·
//                                 getState · getDoc · preload · synthTest {text}
//   speak reads `text` from character `from` on; the whole `text` stays the document shown in the popup.
// Events (emit):  {type:"state", state:"loading"|"idle"|"speaking"|"paused"|"error", sentence, pos, docId, error}
//                 (pos: index in the document of the sentence being spoken, or null)
//                 {type:"status", text, frac}                                  (model loading progress)
//                 {type:"utt", id, event:"start"|"sentence"|"end"|"error"|"interrupted", index, text, message}

import { BgmClient } from "../core/client.js";
import { createLocator } from "./locate.js";

export function createPlayer(emit) {
  let client = null;
  let ready = null;
  let current = null; // {id, u}
  let state = "idle";
  let sentence = null;
  let lastError = null;
  let info = null;
  let doc = { id: 0, text: "" };
  let pos = null;

  // versions before 0.4.9 could download larger stress models; bgmtts2 has only the small one now: free the space
  globalThis.caches?.delete("bgmtts-models-v1").catch(() => {});

  const snapshot = () => ({ state, sentence, pos, docId: doc.id, error: lastError });
  const setState = (s) => { state = s; emit({ type: "state", ...snapshot() }); };

  function ensure() {
    if (!ready) {
      client = new BgmClient(new URL("../core/worker.js", import.meta.url));
      client.onStatus = (text, frac) => emit({ type: "status", text, frac });
      setState("loading");
      ready = client.ready.then((i) => {
        info = i;
        lastError = null;
        if (state === "loading") setState("idle");
        return i;
      }, (e) => {
        ready = null;
        lastError = e.message;
        setState("error");
        throw e;
      });
    }
    return ready;
  }

  function interrupt() {
    if (!current) return;
    const old = current;
    current = null;
    old.u?.stop();
    emit({ type: "utt", id: old.id, event: "interrupted" });
  }

  async function speak({ id, text, voice, speed = 1, volume = 1, from = 0 }) {
    interrupt();
    from = Math.max(0, Math.min(text.length, from | 0));
    if (text !== doc.text) doc = { id: doc.id + 1, text };
    pos = from;
    const locate = createLocator(text, from);
    const job = { id, u: null };
    current = job;
    try {
      await ensure();
    } catch (e) {
      if (current === job) current = null;
      emit({ type: "utt", id, event: "error", message: e.message });
      return { ok: false, error: e.message };
    }
    if (current !== job) return { ok: false, superseded: true };
    if (client.paused) client.resume();
    let started = false;
    setState("speaking");
    job.u = client.speak(text.slice(from), {
      voice, speed, volume,
      onSentence: (index, s) => {
        sentence = s.plain;
        pos = locate.next(s.plain) ?? pos;
        if (!started) { started = true; emit({ type: "utt", id, event: "start" }); }
        emit({ type: "utt", id, event: "sentence", index, text: s.plain, pos });
        emit({ type: "state", ...snapshot(), error: null });
      },
      onEnd: ({ stopped, error }) => {
        if (current === job) { current = null; sentence = null; pos = null; setState("idle"); }
        if (error) emit({ type: "utt", id, event: "error", message: error.message });
        else if (!stopped) emit({ type: "utt", id, event: "end" });
      },
    });
    return { ok: true };
  }

  function stop() {
    interrupt();
    sentence = null;
    pos = null;
    if (client?.paused) client.resume();
    if (state !== "loading" && state !== "error") setState("idle");
  }

  function pause() {
    if (!current || !client) return;
    client.pause();
    setState("paused");
  }

  function resume() {
    if (!client) return;
    client.resume();
    if (current) setState("speaking");
  }

  async function synthTest(text) {
    await ensure();
    const t0 = performance.now();
    const pcm = await client.synthesize(text);
    return { samples: pcm.length, secs: (performance.now() - t0) / 1000, threads: info.threads,
      isolated: globalThis.crossOriginIsolated === true, loadSeconds: info.loadSeconds };
  }

  const getState = () => ({ ...snapshot(), loaded: !!info, threads: info?.threads ?? null });
  const getDoc = () => ({ docId: doc.id, text: doc.text });

  const preload = async () => {
    await ensure();
    return getState();
  };

  return { speak, stop, pause, resume, synthTest, getState, getDoc, preload };
}

export async function handlePlayerCommand(player, m) {
  switch (m.cmd) {
    case "speak": return player.speak(m);
    case "stop": return player.stop();
    case "pause": return player.pause();
    case "resume": return player.resume();
    case "getState": return player.getState();
    case "getDoc": return player.getDoc();
    case "preload": return player.preload();
    case "synthTest": return player.synthTest(m.text);
    default: throw new Error(`unknown player command ${m.cmd}`);
  }
}
