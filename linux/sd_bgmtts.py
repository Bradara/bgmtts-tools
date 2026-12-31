"""BGMTTS output module for Speech Dispatcher: the bgmtts2 voices for Firefox (speechSynthesis), Orca, spd-say, ...

    sd_bgmtts.py [CONFIG]          started by speech-dispatcher (AddModule in speechd.conf, see linux/install.sh)

Speaks the module protocol of Speech Dispatcher 0.11+ on stdin/stdout (its src/modules/module_process.c) and sends the
audio to the server, which plays it. One process per speech-dispatcher. INIT is answered before anything big is
imported: the server waits for it, and Firefox shows no voices until then (numpy and onnxruntime take seconds to read
from the disk after a boot). The models are loaded at the first text (~1 s) and stay in memory. The synthesis is that of the Windows host (windows/host/bgmtts_host.py, installed next to this
file). stderr goes to the module's log: $XDG_RUNTIME_DIR/speech-dispatcher/log/bgmtts.log.
"""
from __future__ import annotations

import html
import logging
import os
import queue
import re
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "windows" / "host")]  # installed copy, or a checkout

log = logging.getLogger("sd_bgmtts")
SR = 24000
MODEL_FILES = ("text.onnx", "decoder.onnx", "stress_small.onnx", "decoder_prosody.onnx", "decoder_gen.onnx")
# name in Speech Dispatcher, bgmtts2 voice, variant shown to the clients
VOICES = [
    ("BGMTTS Симона", "woman", "female1"),
    ("BGMTTS Симона 2", "woman2", "female2"),
    ("BGMTTS Симона 3", "woman3", "female3"),
    ("BGMTTS Симеон", "man", "male1"),
    ("BGMTTS Симеон 2", "man2", "male2"),
]
BY_NAME = {name.lower(): voice for name, voice, _ in VOICES}
BY_TYPE = {variant: voice for _, voice, variant in VOICES}
BY_TYPE.update(male3="man2", child_male="man2", child_female="woman2")


def model_dir() -> Path:
    for p in (HERE / "models", HERE.parent / "third_party" / "bgmtts2-model"):
        if all((p / f).is_file() for f in MODEL_FILES):
            return p
    raise FileNotFoundError(f"no bgmtts2 models in {HERE / 'models'}")


# ---------------------------------------------------------------- text
_MARK_TAG = re.compile(r"""<mark\s+name\s*=\s*(?:"([^"]*)"|'([^']*)')\s*/?>(?:\s*</mark>)?""")
_TAG = re.compile(r"</?[A-Za-z][^<>]*>|<[?!][^<>]*>")
_WORDCHAR = re.compile(r"[^\W_]")
# the server puts a mark after every ". ", also after an abbreviation: the sentence goes on there
_ABBR_END = re.compile(r"(?<![^\W_])(?:[^\W\d_]{1,3}|проф|акад|полк|макс|англ|стр|напр|[^\W\d_]{1,2}-[^\W\d_]{1,2})\.$")


def segments(ssml: str, min_len: int = 20) -> list[tuple[str, list[str]]]:
    """SSML from the server -> [(text, marks that follow it)]. Text is cut only at marks where a sentence really ends
    and at least min_len characters are collected (bgmtts2 also joins shorter sentences); a mark inside a piece is
    reported after the piece, so that a resumed reading can repeat a few words but never skips any."""
    parts, last = [], 0
    for m in _MARK_TAG.finditer(ssml):
        parts.append((ssml[last:m.start()], m.group(1) if m.group(1) is not None else m.group(2)))
        last = m.end()
    parts.append((ssml[last:], None))
    parts = [(html.unescape(_TAG.sub("", t)), k) for t, k in parts]

    out, text, marks = [], "", []
    for i, (t, mark) in enumerate(parts):
        text += t
        if mark is None:
            break
        marks.append(html.unescape(mark))
        rest = "".join(p for p, _ in parts[i + 1:]).lstrip()
        nxt = parts[i + 1][0].lstrip()
        if not _WORDCHAR.search(rest):
            continue  # only a closing quote or bracket is left: it must not be read as a symbol of its own
        if len(text.strip()) < min_len or not nxt or nxt[0].islower() or nxt[0].isdigit():
            continue
        if not re.search(r"[.!?…][\"»“”)\]]*$", text.rstrip()) or _ABBR_END.search(text.rstrip()):
            continue
        out.append((text, marks))
        text, marks = "", []
    if text.strip() or marks:
        out.append((text, marks))
    return out


def speed_of(rate: int) -> float:
    """Speech Dispatcher rate -100..100 -> speed 0.5..2.5, logarithmic: the inverse of what Firefox does, so
    utterance.rate = 1.5 is read exactly 1.5x faster."""
    rate = max(-100, min(100, rate))
    return 2.5 ** (rate / 100) if rate >= 0 else 0.5 ** (-rate / 100)


# ---------------------------------------------------------------- protocol
class Out:
    """The real stdout. One whole message at a time: replies (main thread) and events (speaking thread) mix."""

    def __init__(self, stream):
        self.f = stream
        self.lock = threading.Lock()

    def send(self, data: bytes):
        with self.lock:
            self.f.write(data)
            self.f.flush()

    def line(self, s: str):
        self.send(s.encode("utf-8") + b"\n")

    def audio(self, pcm: bytes):
        # newline and the escape byte are sent as 0x7d + (byte ^ 0x20); the escape byte first
        body = pcm.replace(b"\x7d", b"\x7d\x5d").replace(b"\n", b"\x7d\x2a")
        self.send(b"705-bits=16\n705-num_channels=1\n705-sample_rate=%d\n705-num_samples=%d\n705-big_endian=0\n"
                  b"705-AUDIO\0" % (SR, len(pcm) // 2) + body + b"\n705 AUDIO\n")


class Utterance:
    def __init__(self, text: str, kind: str, voice: str, speed: float, gain: float):
        self.text, self.kind, self.voice, self.speed, self.gain = text, kind, voice, speed, gain
        self.halt = None  # the event that ends it early: "703 STOP" or "704 PAUSE"


class Module:
    CHUNK = 10000  # bytes of one audio message, as in module_process.c: small enough to stop quickly

    def __init__(self, inp, out: Out, models: Path):
        self.inp, self.out, self.models = inp, out, models
        self.settings = {"rate": "0", "volume": "100", "voice": "female1", "synthesis_voice": "NULL"}
        self.synth = None
        self.jobs: queue.Queue = queue.Queue()
        self.current: Utterance | None = None
        self.lock = threading.Lock()  # current and its halt
        threading.Thread(target=self.speaker, daemon=True).start()
        threading.Thread(target=self.preload, daemon=True).start()

    @staticmethod
    def preload():
        """Import the libraries in the background, so that the first text waits only for the models."""
        try:
            import bgmtts_host, bgmtts2, onnxruntime  # noqa: E401, F401
        except Exception:  # noqa: BLE001 — load() fails the same way and reports it
            log.exception("preload failed")

    # ---- speaking thread
    def speaker(self):
        while True:
            u = self.jobs.get()
            self.out.line("701 BEGIN")
            try:
                self.speak(u)
            except BrokenPipeError:
                os._exit(0)
            except Exception:  # noqa: BLE001 — the server waits for an end event in any case
                log.exception("speaking failed")
            with self.lock:
                end = u.halt or "702 END"
                if self.current is u:
                    self.current = None
            self.out.line(end)

    def load(self):
        if self.synth is None:
            from bgmtts_host import Synth
            self.synth = Synth(self.models, 0)
        return self.synth

    def speak(self, u: Utterance):
        import numpy as np

        t0, first = time.perf_counter(), None
        synth = self.load()
        segs = segments(u.text) if u.kind == "SPEAK" else [(u.text, [])]
        for text, marks in segs:
            for vi, sentence in synth.sentences(text, u.voice, False):
                if u.halt:
                    return
                try:
                    for pcm in synth.chunks(sentence, vi, u.speed):
                        if u.gain != 1.0:
                            pcm = (np.frombuffer(pcm, "<i2") * u.gain).astype("<i2").tobytes()
                        for i in range(0, len(pcm), self.CHUNK):
                            if u.halt:
                                return
                            self.out.audio(pcm[i:i + self.CHUNK])
                            first = first or time.perf_counter() - t0
                except BrokenPipeError:
                    raise
                except Exception:  # noqa: BLE001 — skip the sentence, keep reading
                    log.exception("synthesis failed")
            for m in marks:
                if u.halt:
                    return
                self.out.line(f"700-{m}\n700 INDEX MARK")
        log.info("spoke %d chars, first audio after %.2f s, all after %.2f s", len(u.text), first or 0,
                 time.perf_counter() - t0)

    # ---- main thread: commands of the server
    def halt(self, event: str):
        with self.lock:
            if self.current and not self.current.halt:
                self.current.halt = event

    def read_data(self) -> list[str] | None:
        lines = []
        while True:
            raw = self.inp.readline()
            if not raw:
                return None
            if raw == b".\n":
                return lines
            s = raw.decode("utf-8", "replace").rstrip("\n")
            lines.append(s[1:] if s.startswith(".") else s)

    def cmd_speak(self, kind: str):
        self.out.line("202 OK RECEIVING MESSAGE")
        lines = self.read_data()
        if lines is None:
            return
        text = "\n".join(lines)
        if kind == "SOUND_ICON" or not text:
            self.out.line("301 ERROR CANT SPEAK")
            return
        if kind in ("CHAR", "KEY"):
            text = {" ": "интервал", "space": "интервал"}.get(text, text)
            if len(text) > 1:
                text = text.replace("_", " ")  # shift_a
        s = self.settings
        voice = BY_NAME.get(s["synthesis_voice"].lower()) or BY_TYPE.get(s["voice"].lower(), "woman")
        volume = max(-100, min(100, self.number("volume", 100)))
        u = Utterance(text, kind, voice, speed_of(self.number("rate", 0)), (volume + 100) / 200)
        with self.lock:
            self.current = u
        self.out.line("200 OK SPEAKING")  # before any event
        self.jobs.put(u)

    def number(self, name: str, default: int) -> int:
        try:
            return int(self.settings[name])
        except ValueError:
            return default

    def cmd_settings(self, start: str, done: str, check=None):
        self.out.line(start)
        lines = self.read_data()
        if lines is None:
            return
        pairs = [ln.partition("=")[::2] for ln in lines if "=" in ln]
        if check and not check(dict(pairs)):
            self.out.line("303 ERROR INVALID PARAMETER OR VALUE")
            return
        if start.startswith("203"):
            self.settings.update(pairs)
        self.out.line(done)

    def cmd_voices(self, args: list[str]):
        lang = args[0].lower().replace("_", "-") if args else ""
        variant = args[1].lower() if len(args) > 1 else ""
        rows = [f"200-{n}\tbg-BG\t{v}" for n, _, v in VOICES if variant in ("", "none", v)]
        if lang and lang.split("-")[0] != "bg":
            rows = []
        self.out.line("\n".join(rows + ["200 OK VOICE LIST SENT"]))

    def run(self):
        while True:
            raw = self.inp.readline()
            if not raw:
                return
            cmd = raw.decode("utf-8", "replace").strip()
            if cmd in ("SPEAK", "CHAR", "KEY", "SOUND_ICON"):
                self.cmd_speak(cmd)
            elif cmd == "STOP":  # no reply: the speaking thread sends the event
                self.halt("703 STOP")
            elif cmd == "PAUSE":  # the server repeats the text from the last played mark on resume
                self.halt("704 PAUSE")
            elif cmd == "SET":
                self.cmd_settings("203 OK RECEIVING SETTINGS", "203 OK SETTINGS RECEIVED")
            elif cmd == "AUDIO":
                self.cmd_settings("207 OK RECEIVING AUDIO SETTINGS", "203 OK AUDIO INITIALIZED",
                                  lambda d: d.get("audio_output_method") == "server")
            elif cmd == "LOGLEVEL":
                self.cmd_settings("207 OK RECEIVING LOGLEVEL SETTINGS", "203 OK LOGLEVEL SET")
            elif cmd.split(" ")[:2] == ["LIST", "VOICES"]:
                self.cmd_voices(cmd.split()[2:])
            elif cmd.startswith("DEBUG"):
                self.out.line("200 OK DEBUGGING " + ("ON" if cmd.startswith("DEBUG ON") else "OFF"))
            elif cmd == "QUIT":
                self.out.line("210 OK QUIT")
                return
            else:
                self.out.line("300 ERR UNKNOWN COMMAND")


def main() -> int:
    logging.basicConfig(level=logging.INFO, stream=sys.stderr, format="%(asctime)s %(levelname)s %(message)s")
    out = Out(os.fdopen(os.dup(1), "wb"))
    os.dup2(2, 1)  # whatever a library prints must not get into the protocol
    inp = sys.stdin.buffer
    if inp.readline().strip() != b"INIT":
        log.error("started by hand? the first line must be INIT")
        return 3
    try:
        from importlib.util import find_spec  # looks for them without importing
        missing = [m for m in ("bgmtts_host", "numpy", "bgmtts2", "onnxruntime") if not find_spec(m)]
        if missing:
            raise ImportError("missing Python packages: " + ", ".join(missing))
        models = model_dir()
    except Exception as e:  # noqa: BLE001
        out.line(f"399-{str(e).splitlines()[0] if str(e) else type(e).__name__}\n399 ERR CANT INIT MODULE")
        return 1
    out.line("299-BGMTTS: Bulgarian voices\n299 OK LOADED SUCCESSFULLY")
    try:
        Module(inp, out, models).run()
    except BrokenPipeError:
        pass
    return 0


if __name__ == "__main__":
    rc = main()
    sys.stderr.flush()
    os._exit(rc)  # do not wait for a running synthesis
