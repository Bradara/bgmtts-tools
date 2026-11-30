// Main-thread side of core/worker.js: a speech client with gapless playback through Web Audio.
//
//   const tts = new BgmClient(new URL("./worker.js", import.meta.url));
//   await tts.ready;
//   const u = tts.speak("Здравейте!", { voice: "man", speed: 1.1, onSentence: (i, s) => highlight(s.plain) });
//   await u.finished;          // resolves {stopped, error}
//   tts.stop(); tts.pause(); tts.resume();
//
// Workers: one planner (stress model; text -> stressed sentences) and `pool` voice workers that synthesize
// sentences in parallel. With cross-origin isolation one voice worker uses several WASM threads; without it
// (Firefox extension pages, plain http pages) WASM is single-threaded, so several voice workers share the load
// and the first long sentence is cut at a comma to make the first sound come sooner.
//
// onSentence fires when a sentence becomes audible, measured on the AudioContext clock, so it also waits
// while playback is paused.

export class BgmClient {
  constructor(workerUrl, { stress = true, stressModel = "small", threads, pool } = {}) {
    const isolated = globalThis.crossOriginIsolated === true;
    const cores = navigator.hardwareConcurrency || 2;
    this.isolated = isolated;
    this.threads = threads ?? (isolated ? Math.min(4, cores) : 1);
    this.poolSize = pool ?? (isolated ? 1 : Math.max(1, Math.min(3, Math.floor(cores / 2))));
    this.firstMax = isolated ? 0 : 60;
    this.maxAhead = this.poolSize + 2;
    this.ctx = null;
    this.current = null;
    this.onStatus = () => {};
    this._next = 1;
    this._jobs = new Map(); // id -> Utterance | Synthesis
    this._paused = false;

    this.stress = stress;
    const make = (init) => {
      const w = new Worker(workerUrl, { type: "module" });
      w.busy = false;
      const r = new Promise((resolve, reject) => {
        w.onmessage = ({ data }) => {
          if (data.type === "ready") resolve(data);
          else if (data.type === "error" && data.where === "init") reject(new Error(data.message));
          else this._onMessage(w, data);
        };
        w.onerror = (e) => reject(new Error(e.message || "worker failed"));
      });
      w.postMessage({ type: "init", ...init });
      return { w, r };
    };
    this._make = make;
    const planner = make({ stress, stressModel, voice: false, threads: 1 });
    const voices = Array.from({ length: this.poolSize }, () => make({ stress: false, voice: true, threads: this.threads }));
    this.planner = planner.w;
    this.voiceWorkers = voices.map((v) => v.w);
    // progress: the voice workers' status is representative
    this.ready = Promise.all([planner.r, ...voices.map((v) => v.r)]).then(([p, v]) => {
      this.info = { loadSeconds: Math.max(p.loadSeconds, v.loadSeconds), voices: v.voices, threads: this.threads,
        pool: this.poolSize, isolated, stressModel: p.stressModel };
      return this.info;
    });
  }

  /** Load another stress model: a new planner replaces the old one (what is being read is stopped).
   *  Resolves with the model actually loaded (small when the requested one is not downloaded). */
  async setStressModel(stressModel) {
    this.stop();
    const old = this.planner;
    const p = this._make({ stress: this.stress, stressModel, voice: false, threads: 1 });
    this.planner = p.w;
    old.terminate();
    const r = await p.r;
    if (this.info) this.info.stressModel = r.stressModel;
    return r.stressModel;
  }

  /** Stop all workers. */
  dispose() {
    this.stop();
    this.planner.terminate();
    for (const w of this.voiceWorkers) w.terminate();
    this.ctx?.close();
  }

  _audio() {
    if (!this.ctx) this.ctx = new AudioContext({ sampleRate: 24000, latencyHint: "playback" });
    if (this.ctx.state === "suspended" && !this._paused) this.ctx.resume();
    return this.ctx;
  }

  _onMessage(w, m) {
    if (m.type === "status") { if (w === this.voiceWorkers[0]) this.onStatus(m.text, m.frac); return; }
    if (m.type === "pcm" || (m.type === "error" && m.where === "synthSentence")) { w.busy = false; this._pump(); }
    const job = this._jobs.get(m.id);
    if (job) job._on(m);
  }

  /** Give idle voice workers the next sentences of the current jobs. */
  _pump() {
    for (const job of this._jobs.values()) {
      while (job.wantsMore()) {
        const w = this.voiceWorkers.find((x) => !x.busy);
        if (!w) return;
        const s = job.takeNext();
        w.busy = true;
        w.postMessage({ type: "synthSentence", id: job.id, index: s.index, text: s.text, voice: s.voice, speed: job.speed });
      }
    }
  }

  _start(job, text, voice) {
    this._jobs.set(job.id, job);
    this.planner.postMessage({ type: "plan", id: job.id, text, voice, firstMax: this.firstMax });
  }

  /** Speak text; stops whatever is playing. Returns an Utterance. */
  speak(text, opts = {}) {
    this.stop();
    const u = new Utterance(this, this._next++, opts);
    this.current = u;
    this._start(u, text, opts.voice);
    return u;
  }

  /** Synthesize without playing: resolves Float32Array (24 kHz). */
  synthesize(text, opts = {}) {
    const job = new Synthesis(this, this._next++, opts);
    this._start(job, text, opts.voice);
    return job.result;
  }

  stop() {
    if (this.current) this.current.stop();
    this.current = null;
  }

  pause() { this._paused = true; this.ctx?.suspend(); }
  resume() { this._paused = false; this.ctx?.resume(); }
  get paused() { return this._paused; }
}

/** Common bookkeeping: planned sentences, dispatch order, in-order results. */
class Job {
  constructor(client, id, { speed = 1 }) {
    Object.assign(this, { client, id, speed });
    this.sentences = [];   // planned, by index
    this.count = null;     // known when planning is done
    this.dispatched = 0;
    this.results = new Map();
    this.nextOut = 0;      // next index to hand out in order
    this.closed = false;
  }

  wantsMore() { return !this.closed && this.dispatched < this.sentences.length && this.dispatched < this.limit(); }
  limit() { return Infinity; }
  takeNext() { return this.sentences[this.dispatched++]; }

  _on(m) {
    if (this.closed) return;
    if (m.type === "sentence") { this.sentences[m.index] = m; this.client._pump(); }
    else if (m.type === "planned") { this.count = m.count; this._flush(); }
    else if (m.type === "pcm") { this.results.set(m.index, m); this._flush(); }
    else if (m.type === "error") this._fail(new Error(m.message));
  }

  _flush() {
    while (this.results.has(this.nextOut)) {
      const r = this.results.get(this.nextOut);
      this.results.delete(this.nextOut);
      this._out({ ...this.sentences[this.nextOut], ...r });
      this.nextOut++;
    }
    this._maybeEnd();
  }

  _close() {
    this.closed = true;
    this.client._jobs.delete(this.id);
    this.client.planner.postMessage({ type: "cancel", id: this.id });
  }
}

class Synthesis extends Job {
  constructor(client, id, opts) {
    super(client, id, opts);
    this.parts = [];
    this.result = new Promise((resolve, reject) => { this._resolve = resolve; this._reject = reject; });
  }

  _out(c) { this.parts.push(c.pcm); }

  _maybeEnd() {
    if (this.count === null || this.nextOut < this.count) return;
    this._close();
    const out = new Float32Array(this.parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of this.parts) { out.set(p, o); o += p.length; }
    this._resolve(out);
  }

  _fail(e) { this._close(); this._reject(e); }
}

class Utterance extends Job {
  constructor(client, id, { volume = 1, speed = 1, onSentence = () => {}, onEnd = () => {}, onError = () => {} }) {
    super(client, id, { speed });
    Object.assign(this, { volume, onSentence, onEnd, onError });
    this.playing = [];       // {src, start, m, fired}
    this.played = 0;
    this.t = 0;              // AudioContext time where the next chunk starts
    this.ticker = null;
    this.stopped = false;
    this.finished = new Promise((r) => { this._finish = r; });
  }

  // backpressure: synthesize at most maxAhead sentences beyond what has finished playing
  limit() { return this.played + this.client.maxAhead; }

  _out(m) {
    const ctx = this.client._audio();
    const buf = ctx.createBuffer(1, m.pcm.length, m.sampleRate);
    buf.copyToChannel(m.pcm, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const gain = ctx.createGain();
    gain.gain.value = this.volume;
    src.connect(gain).connect(ctx.destination);
    const start = Math.max(this.t, ctx.currentTime + 0.05);
    this.t = start + buf.duration;
    const chunk = { src, start, m, fired: false };
    this.playing.push(chunk);
    src.onended = () => {
      this.playing = this.playing.filter((c) => c !== chunk);
      this.played++;
      this.client._pump();
      this._maybeEnd();
    };
    src.start(start);
    if (!this.ticker) this.ticker = setInterval(() => this._tick(), 40);
    this._tick();
  }

  _tick() {
    const now = this.client.ctx?.currentTime ?? 0;
    for (const c of this.playing) {
      if (!c.fired && now >= c.start - 0.02) { c.fired = true; this.onSentence(c.m.index, c.m); }
    }
  }

  _maybeEnd() {
    if (this.count !== null && this.played >= this.count && this.playing.length === 0) this._end(false);
  }

  _fail(e) { this.onError(e); this._end(false, e); }

  _end(stopped, error = null) {
    if (this._ended) return;
    this._ended = true;
    clearInterval(this.ticker);
    if (!this.closed) this._close();
    if (this.client.current === this) this.client.current = null;
    this.onEnd({ stopped, error });
    this._finish({ stopped, error });
  }

  stop() {
    if (this._ended) return;
    this.stopped = true;
    this._close();
    for (const { src } of this.playing) { try { src.stop(); } catch { /* not started */ } }
    this.playing = [];
    this._end(true);
  }
}
