"""BGMTTS host — keeps the bgmtts models loaded and speaks over a named pipe for the SAPI engine (bgmtts_sapi.dll).

    pythonw bgmtts_host.py [--models DIR] [--threads N] [--idle-minutes M] [--log FILE]

One host per Windows session: \\\\.\\pipe\\bgmtts-v1-s<session id>. The pipe is message-mode, one request per
connection (multiprocessing.connection framing = raw messages, no auth handshake):

    client -> host   JSON  {"op":"speak", "text":..., "voice":"woman"|"man"|"woman2"|"man2"|"woman3", "speed":1.0, "tags":false}
                           {"op":"ping"} | {"op":"quit"}
    host -> client   b"S" + UTF-8 sentence text      (before its audio; informational)
                     b"A" + PCM int16 LE, 24 kHz mono (one sentence, trimmed + end pause)
                     b"E" + UTF-8 message            (error; the reading goes on where possible)
                     b"D"                            (done)
                     b"P" + JSON                     (reply to ping)

To stop speaking the client simply closes the pipe; the host notices on its next write.
Derived from bgmtts2 by monydochev (MIT).
"""
from __future__ import annotations

import argparse
import ctypes
import json
import logging
import os
import re
import sys
import threading
import time
import unicodedata
from logging.handlers import RotatingFileHandler
from multiprocessing.connection import Listener
from pathlib import Path

# numpy is used only for small array work here; one OpenBLAS thread instead of one per core saves ~0.5 GB of
# committed memory in a process that stays resident
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import numpy as np  # noqa: E402

PROTOCOL = 1
VERSION = "0.4.0"
SR = 24000
log = logging.getLogger("bgmtts-host")


def session_id() -> int:
    sid = ctypes.c_ulong(0)
    k32 = ctypes.windll.kernel32
    k32.ProcessIdToSessionId(k32.GetCurrentProcessId(), ctypes.byref(sid))
    return sid.value


def pipe_address() -> str:
    return os.environ.get("BGMTTS_PIPE") or rf"\\.\pipe\bgmtts-v{PROTOCOL}-s{session_id()}"


def _token_info() -> tuple[str, int, bool]:
    """(user SID string, integrity RID, elevated) of this process."""
    a32, k32 = ctypes.windll.advapi32, ctypes.windll.kernel32
    k32.GetCurrentProcess.restype = ctypes.c_void_p
    tok = ctypes.c_void_p()
    a32.OpenProcessToken(ctypes.c_void_p(k32.GetCurrentProcess()), 0x8, ctypes.byref(tok))  # TOKEN_QUERY

    def info(cls):
        n = ctypes.c_ulong()
        a32.GetTokenInformation(tok, cls, None, 0, ctypes.byref(n))
        buf = ctypes.create_string_buffer(n.value)
        a32.GetTokenInformation(tok, cls, buf, n, ctypes.byref(n))
        return buf

    user = info(1)  # TokenUser: SID_AND_ATTRIBUTES, the SID pointer first
    sid_ptr = ctypes.cast(user, ctypes.POINTER(ctypes.c_void_p))[0]
    s = ctypes.c_wchar_p()
    a32.ConvertSidToStringSidW(ctypes.c_void_p(sid_ptr), ctypes.byref(s))
    sid = s.value
    k32.LocalFree(s)
    label = info(25)  # TokenIntegrityLevel
    a32.GetSidSubAuthorityCount.restype = ctypes.POINTER(ctypes.c_ubyte)
    a32.GetSidSubAuthority.restype = ctypes.POINTER(ctypes.c_ulong)
    lsid = ctypes.c_void_p(ctypes.cast(label, ctypes.POINTER(ctypes.c_void_p))[0])
    rid = a32.GetSidSubAuthority(lsid, a32.GetSidSubAuthorityCount(lsid)[0] - 1)[0]
    elev = info(20)  # TokenElevation
    elevated = bool(ctypes.cast(elev, ctypes.POINTER(ctypes.c_ulong))[0])
    k32.CloseHandle(tok)
    return sid, rid, elevated


class _SecurityAttributes(ctypes.Structure):
    _fields_ = [("nLength", ctypes.c_ulong), ("lpSecurityDescriptor", ctypes.c_void_p), ("bInheritHandle", ctypes.c_int)]


_PIPE_SA = None  # kept alive for the life of the process


def secure_pipes(user_sid: str) -> str:
    """Make multiprocessing create the pipe with an explicit security descriptor:

    - DACL: full access for this user, SYSTEM and Administrators only (not other users of the machine);
    - mandatory label Low (no-write-up from Low): programs of this user at Medium or Low integrity can connect even
      when the host itself runs elevated. Without it, a host started from an elevated program (e.g. the installer)
      owns a High-integrity pipe that ordinary programs (Firefox, NVDA) cannot open: ERROR_ACCESS_DENIED.
    """
    global _PIPE_SA
    import _winapi

    sddl = f"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{user_sid})S:(ML;;NW;;;LW)"
    psd = ctypes.c_void_p()
    if not ctypes.windll.advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, ctypes.byref(psd), None):
        raise OSError(ctypes.get_last_error(), "ConvertStringSecurityDescriptorToSecurityDescriptorW")
    _PIPE_SA = _SecurityAttributes(ctypes.sizeof(_SecurityAttributes), psd, 0)
    sa_addr = ctypes.addressof(_PIPE_SA)
    original = _winapi.CreateNamedPipe

    def create_named_pipe(name, open_mode, pipe_mode, max_instances, out_size, in_size, timeout, _sa):
        return original(name, open_mode, pipe_mode, max_instances, out_size, in_size, timeout, sa_addr)

    _winapi.CreateNamedPipe = create_named_pipe  # used by multiprocessing.connection.PipeListener
    return sddl


def no_power_throttling() -> bool:
    """Opt out of EcoQoS. Windows 11 runs window-less background processes on efficiency cores at low clock,
    which makes synthesis 2-3x slower; speech must answer quickly."""

    class PowerThrottlingState(ctypes.Structure):
        _fields_ = [("Version", ctypes.c_ulong), ("ControlMask", ctypes.c_ulong), ("StateMask", ctypes.c_ulong)]

    k32 = ctypes.windll.kernel32
    k32.GetCurrentProcess.restype = ctypes.c_void_p
    state = PowerThrottlingState(1, 0x1, 0)  # PROCESS_POWER_THROTTLING_EXECUTION_SPEED: control it, turn it off
    process_power_throttling = 4             # PROCESS_INFORMATION_CLASS.ProcessPowerThrottling
    return bool(k32.SetProcessInformation(ctypes.c_void_p(k32.GetCurrentProcess()), process_power_throttling,
                                          ctypes.byref(state), ctypes.sizeof(state)))


# ---------------------------------------------------------------- text (same rules as core/engine.js sanitize)
CYR_MAP = {
    "ы": "и", "Ы": "И", "э": "е", "Э": "Е", "ё": "йо", "Ё": "Йо", "і": "и", "І": "И", "ї": "йи", "Ї": "Йи",
    "є": "е", "Є": "Е", "ґ": "г", "Ґ": "Г", "ў": "у", "Ў": "У", "ј": "й", "Ј": "Й", "љ": "л", "Љ": "Л",
    "њ": "н", "Њ": "Н", "ћ": "ч", "Ћ": "Ч", "ђ": "дж", "Ђ": "Дж", "џ": "дж", "Џ": "Дж", "ѓ": "г", "Ѓ": "Г",
    "ќ": "к", "Ќ": "К", "ѕ": "дз", "Ѕ": "Дз",
}
BG_LETTER = re.compile(r"[а-яА-ЯѝЍѐЀ]")
VOWELS = "аеиоуъюяАЕИОУЪЮЯ"
_CTRL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_CYR = re.compile(r"[\u0400-\u04ff]")
_PLUS = re.compile(r"\+(?![аеиоуъюяѝѐАЕИОУЪЮЯЍЀ])")
_LONE_MARK = re.compile(r"(^|[^\w])[\u0300\u0301]+")
_WORD = re.compile(r"[+\u0400-\u04ff\u0300\u0301]+")


def _fix_word(m: re.Match) -> str:
    out, marked = [], False
    for ch in unicodedata.normalize("NFD", m.group(0)):
        if ch in "\u0300\u0301":
            if not marked and out and out[-1] in VOWELS:
                out.append(ch)
                marked = True
        elif ch == "+":
            if not marked:
                out.append(ch)
                marked = True
        else:
            out.append(ch)
    return unicodedata.normalize("NFC", "".join(out))


def sanitize(text: str) -> str:
    """Make arbitrary text safe for the upstream frontend (see core/engine.js sanitize)."""
    s = _CTRL.sub(" ", unicodedata.normalize("NFC", text or ""))
    s = _CYR.sub(lambda m: CYR_MAP.get(m.group(0), m.group(0) if BG_LETTER.match(m.group(0)) else " "), s)
    s = _PLUS.sub(" плюс ", s)
    s = _LONE_MARK.sub(r"\1", s)
    return _WORD.sub(_fix_word, s)


# abbreviations the upstream normalizer does not know (see core/engine.js expandAbbrev; keep the two in step)
_B0 = r"(?<![^\W_])"  # start of a word
_UP = r"(?=[А-ЯЀЍA-Z])"
_ABBR = [(re.compile(a), b) for a, b in [
    (_B0 + r"(пр|сл)\.\s*Х\.(?![^\W\d_])", r"\1. Хр."),
    (_B0 + r"пр\.\s*(?=Христа)", "преди "),
    (_B0 + r"сл\.\s*(?=Христа)", "след "),
    (_B0 + r"вр\.\s*изп\.\s*", "временно изпълняващ "),
    (_B0 + r"гл\.\s*ас\.\s*", "главен асистент "),
    (_B0 + r"бел\.\s*ред\.", "бележка на редакцията"),
    (_B0 + r"г-н(?![^\W\d_])", "господин"), (_B0 + r"Г-н(?![^\W\d_])", "Господин"),
    (_B0 + r"г-жа(?![^\W\d_])", "госпожа"), (_B0 + r"Г-жа(?![^\W\d_])", "Госпожа"),
    (_B0 + r"г-ца(?![^\W\d_])", "госпожица"), (_B0 + r"Г-ца(?![^\W\d_])", "Госпожица"),
    (_B0 + r"о-в(?![^\W\d_])", "остров"),
    (_B0 + r"вж\.\s*", "виж "), (_B0 + r"Вж\.\s*", "Виж "),
    (_B0 + r"ок\.\s*", "около "), (_B0 + r"Ок\.\s*", "Около "),
    (_B0 + r"св\.\s*" + _UP, "свети "), (_B0 + r"Св\.\s*" + _UP, "Свети "),
    (_B0 + r"акад\.\s*", "академик "),
    (_B0 + r"ген\.\s*" + _UP, "генерал "),
    (_B0 + r"срв\.\s*", "сравни "),
    (_B0 + r"изд\.\s*(?=[А-ЯЀЍA-Z„\"«])", "издателство "),
    (_B0 + r"макс\.\s*", "максимум "),
    (_B0 + r"мин\.\s*(?=\d)", "минимум "),
]]
_ERA = re.compile(r"(?:(" + _B0 + r"[^\W\d_]+)(\s+))?" + _B0 +
                  r"(\d{1,3}(?:[  ]?\d{3})*|\d+)\s*(?:г\.|год\.)\s*(пр|сл)\.\s*Хр\.")
_CENTURY = re.compile(_B0 + r"([IVXLC]{1,7})\s*(?:в\.|век)")
_ROMAN = {"I": 1, "V": 5, "X": 10, "L": 50, "C": 100}


def _roman(s: str) -> int:
    n = 0
    for i, c in enumerate(s):
        v = _ROMAN[c]
        n += -v if i + 1 < len(s) and _ROMAN[s[i + 1]] > v else v
    return n


def _ord_suffix(n: int) -> str:
    if 11 <= n % 100 <= 19:
        return "ти"
    return {1: "ви", 2: "ри", 7: "ми", 8: "ми"}.get(n % 10, "ти")


def _era(m: re.Match) -> str:
    word, sp, num, era = m.group(1), m.group(2), m.group(3), m.group(4)
    if word and word.lower() in ("през", "в", "във", "от", "до"):
        return m.group(0)
    n = int(re.sub(r"\D", "", num))
    years = "една година" if n == 1 else f"{num} години"
    return f"{word + sp if word else ''}{years} {'преди' if era == 'пр' else 'след'} Христа"


def _century(m: re.Match) -> str:
    n = _roman(m.group(1))
    return f"{n}-{_ord_suffix(n)} век" if 1 <= n <= 30 else m.group(0)


def expand_abbrev(text: str) -> str:
    """Write out "4000 г. пр. Х.", "XIX в.", "вж.", "ок.", "г-н", ... (see core/engine.js expandAbbrev)."""
    s = text
    for rx, to in _ABBR:
        s = rx.sub(to, s)
    s = _ERA.sub(_era, s)
    return _CENTURY.sub(_century, s)


_BLOCK_PART = re.compile(r".*?(?:[.!?…]+[\"»“”)]?(?=\s|$)|$)\s*", re.S)


def split_blocks(text: str, max_len: int = 300) -> list[str]:
    """Lines, cut at sentence ends into pieces of at most ~max_len characters (see core/engine.js splitBlocks)."""
    out = []
    for line in re.split(r"\r?\n", text):
        cur = ""
        for p in (x for x in _BLOCK_PART.findall(line) if x.strip()):
            if cur and len(cur) + len(p) > max_len:
                out.append(cur.strip())
                cur = ""
            cur += p
        if cur.strip():
            out.append(cur.strip())
    return out


def split_long(sentence: str, max_len: int = 250) -> list[str]:
    """Cap one synthesized piece (see core/engine.js splitLong)."""
    out, s = [], sentence
    while len(s) > max_len:
        head = s[:max_len]
        cut = max(head.rfind(", "), head.rfind("; "), head.rfind(": "), head.rfind(" — "))
        if cut < max_len / 3:
            cut = head.rfind(" ")
        if cut < max_len / 3:
            cut = max_len - 1
        out.append(s[:cut + 1].strip())
        s = s[cut + 1:].strip()
    if s:
        out.append(s)
    return out


# ---------------------------------------------------------------- stress model ("речник")
# small is installed with the voice; base/large are downloaded per user by tools/bgmtts-settings.ps1 into
# %LOCALAPPDATA%\BGMTTS\models (checked there by size and SHA-256) and chosen in HKCU\Software\BGMTTS StressModel.
STRESS_MODELS = {"small": ("stress_small.onnx", 18430612), "base": ("stress_base.onnx", 100648995),
                 "large": ("stress_large.onnx", 238771807)}


def user_models() -> Path:
    return Path(os.environ.get("LOCALAPPDATA", ".")) / "BGMTTS" / "models"


def wanted_stress() -> str:
    r"""BGMTTS_STRESS, else HKCU\Software\BGMTTS StressModel, else small."""
    name = os.environ.get("BGMTTS_STRESS", "")
    if not name:
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\BGMTTS") as k:
                name = str(winreg.QueryValueEx(k, "StressModel")[0])
        except OSError:
            name = ""
    name = name.strip().lower()
    return name if name in STRESS_MODELS else "small"


def stress_file(name: str, model_dir: Path) -> tuple[str, Path]:
    """(the model actually usable, its path): a downloaded model only when complete, else small."""
    if name != "small":
        f, size = STRESS_MODELS[name]
        p = user_models() / f
        if p.is_file() and p.stat().st_size == size:
            return name, p
    return "small", model_dir / STRESS_MODELS["small"][0]


# ---------------------------------------------------------------- synthesis
STRETCH_ABOVE = 1.2  # as bgmtts2 TTS.synth(stretch_above=1.2) and core/engine.js
SPLIT_DECODER = ("decoder_prosody.onnx", "decoder_gen.onnx")  # bgmtts2 streaming (bgmtts2/stream.py)


def stream_enabled() -> bool:
    """BGMTTS_STREAM=0 turns the streaming decoder off (whole sentences, as before 0.2.0)."""
    return os.environ.get("BGMTTS_STREAM", "1").strip() not in ("0", "false", "no", "off")
class Synth:
    def __init__(self, model_dir: Path, threads: int):
        from bgmtts2 import TTS
        from bgmtts2 import tts as tts_mod
        from bgmtts2.frontend.normalize import alone_text

        import onnxruntime as ort

        t0 = time.perf_counter()
        # Own session options: a fixed, small thread pool without spinning. onnxruntime's default (one thread per
        # core, spinning) makes the three sessions fight for the cores — 3-4x slower on hybrid CPUs — and keeps
        # cores busy while the resident host is idle.
        threads = threads or min(4, os.cpu_count() or 4)
        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        so.inter_op_num_threads = 1
        so.add_session_config_entry("session.intra_op.allow_spinning", "0")
        so.enable_cpu_mem_arena = False  # ~115 MB less resident memory for ~10% speed
        prov = ["CPUExecutionProvider"]
        self.tts = TTS(model_dir=str(model_dir), stress=None)  # loads the frontend data; sessions replaced below
        # the full (float32) voice model: the split decoder for streaming exists only in float32, and on a desktop CPU
        # it is as fast as int8 (the extensions use the int8 model for size)
        self.tts._text = ort.InferenceSession(str(model_dir / "text.onnx"), so, providers=prov)
        self.tts._dec = ort.InferenceSession(str(model_dir / "decoder.onnx"), so, providers=prov)
        self.ort, self.so, self.prov, self.model_dir = ort, so, prov, model_dir
        self.stress_wanted = wanted_stress()
        self.stress_name, path = stress_file(self.stress_wanted, model_dir)
        self.tts._stress = ort.InferenceSession(str(path), so, providers=prov)
        self.mod = tts_mod
        self.alone_text = alone_text
        # Streaming: the decoder split in a whole-sentence prosody part and a generator run on growing windows, so the
        # first audio of a sentence is ready after ~50 ms instead of after the whole sentence (0.1-0.5 s and more).
        self.parts = None
        if stream_enabled() and all((model_dir / f).is_file() for f in SPLIT_DECODER):
            from bgmtts2.stream import _Parts, stream_sentence
            self.parts = _Parts(model_dir, so)
            self.stream_sentence = stream_sentence
        self.lock = threading.Lock()
        self.tts.synth("Проба.")  # warm up
        if self.parts:
            for _ in self.chunks("Проба.", 0, 1.0):  # warm up the split decoder too
                pass
        self.load_seconds = time.perf_counter() - t0
        log.info("models loaded from %s in %.1f s (threads=%d, stress model %s, streaming %s)", model_dir,
                 self.load_seconds, threads, self.stress_name, "on" if self.parts else "off")

    def sync_stress(self):
        """Load the stress model chosen in the settings if it changed (checked before every reading)."""
        wanted = wanted_stress()
        if wanted == self.stress_wanted:
            return
        self.stress_wanted = wanted
        name, path = stress_file(wanted, self.model_dir)
        if name == self.stress_name:
            if name != wanted:
                log.warning("stress model %s is not downloaded; using %s", wanted, name)
            return
        t0 = time.perf_counter()
        try:
            sess = self.ort.InferenceSession(str(path), self.so, providers=self.prov)
        except Exception:  # noqa: BLE001
            log.exception("cannot load the stress model %s", path)
            return
        with self.lock:
            self.tts._stress = sess
            self.stress_name = name
        log.info("stress model %s loaded in %.1f s", name, time.perf_counter() - t0)

    def sentences(self, text: str, voice: str, tags: bool):
        text = expand_abbrev(sanitize(text))
        vi = self.mod._voice(voice)
        segs = []
        if tags:
            last = 0
            for m in self.mod._VTAG.finditer(text):
                segs.append((vi, text[last:m.start()]))
                vi, last = self.mod._voice(m.group(1)), m.end()
            segs.append((vi, text[last:]))
        else:
            segs.append((vi, text))
        for vi, seg in segs:
            if not seg.strip():
                continue
            # only symbols or one letter ("?", "...", "т"): say their names (screen readers send such texts)
            seg = self.alone_text(seg) or seg
            for block in split_blocks(seg):
                try:
                    with self.lock:
                        st = self.tts.stress_text(block)
                except Exception as e:  # noqa: BLE001 — a bad block must not stop the reading
                    log.warning("stress failed (%s): %r", e, block[:80])
                    st = block
                for s in self.mod._sentences(st):
                    for piece in split_long(s):
                        yield vi, piece

    def pcm(self, sentence: str, vi: int, speed: float) -> bytes:
        """One sentence -> 16-bit PCM. Above 1.2 it is made at 1.0 and time-stretched with the pitch kept (WSOLA), as
        bgmtts2 does: clear at the 2-3x speeds of screen readers. word_gap 1 = at most 25 ms between words."""
        stretch = speed > STRETCH_ABOVE
        with self.lock:
            w = self.tts._sentence(sentence, 1.0 if stretch else speed, vi, 1, None)
        if stretch:
            w = self.mod.wsola(w, speed)
        return to_pcm16(w)

    def chunks(self, sentence: str, vi: int, speed: float):
        """One sentence -> 16-bit PCM pieces as soon as they are made (streaming decoder), the last one being the end
        pause. Above 1.2 the pieces are made at 1.0 and sped up by WsolaStream (the same result as wsola() on the whole
        sentence). The whole sentence at once when the split decoder is missing. The lock is held only while a piece
        is computed, not while the client plays it."""
        if not self.parts:
            yield self.pcm(sentence, vi, speed)
            return
        stretch = WsolaStream(speed) if speed > STRETCH_ABOVE else None
        gen = self.stream_sentence(self.tts, sentence, 1.0 if stretch else speed, vi, parts=self.parts)
        try:
            while True:
                with self.lock:
                    w = next(gen, None)
                    if w is None:
                        w, last = (stretch.end() if stretch else None), True
                    else:
                        w, last = (stretch.push(w) if stretch else w), False
                if w is not None and len(w):
                    yield to_pcm16(w)
                if last:
                    return
        finally:
            gen.close()


class WsolaStream:
    """bgmtts2.tts.wsola() on audio that arrives in pieces: push() returns the output that is final so far, end() the
    rest. The result is identical to wsola(whole audio, rate): window k is computed as soon as all the input it can
    look at (its +-tol search range and the continuation of the previous window) has arrived; the zero padding of the
    original is appended at end()."""

    def __init__(self, rate: float, win: int = 720, tol: int = 240):
        self.rate, self.win, self.tol, self.hop = rate, win, tol, win // 2
        self.w = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(win) / win)).astype(np.float32)
        self.xp = np.zeros(tol, np.float32)  # the padded input from xp index self.base on
        self.base = 0
        self.n_in = 0                         # input samples received
        self.k = 0                            # next window
        self.prev = tol                       # xp start of the previous window
        self.acc = np.zeros(win, np.float32)  # overlap-add of output [k*hop, k*hop + win)

    def _target(self, k: int) -> int:
        return self.tol + int(round(k * self.hop * self.rate))

    def _window(self) -> np.ndarray:
        """Process window k; returns its finished output hop."""
        k, hop, win, tol = self.k, self.hop, self.win, self.tol
        target = self._target(k)
        if k == 0:
            best = target
        else:
            b = self.base
            nat = self.xp[self.prev + hop - b: self.prev + hop + win - b]
            lo = max(0, target - tol)
            seg = self.xp[lo - b: target + tol + win - b]
            best = lo + int(np.argmax(np.correlate(seg, nat, mode="valid")))
        self.acc += self.xp[best - self.base: best + win - self.base] * self.w
        self.prev = best
        self.k += 1
        out = self.acc[:hop].copy()
        self.acc = np.concatenate([self.acc[hop:], np.zeros(hop, np.float32)])
        # input before both the next window's search range and its continuation point is no longer needed
        keep = min(self.prev, max(0, self._target(self.k) - tol))
        if keep > self.base:
            self.xp = self.xp[keep - self.base:]
            self.base = keep
        return out

    def push(self, x: np.ndarray) -> np.ndarray:
        self.xp = np.concatenate([self.xp, x.astype(np.float32)])
        self.n_in += len(x)
        out = []
        while self._target(self.k) + self.tol + self.win <= self.tol + self.n_in:
            out.append(self._window())
        return np.concatenate(out) if out else np.zeros(0, np.float32)

    def end(self) -> np.ndarray:
        n_out = int(self.n_in / self.rate)
        done = self.k * self.hop
        pad = self.win + self.tol + int(self.hop * self.rate) + 1
        self.xp = np.concatenate([self.xp, np.zeros(pad, np.float32)])
        out = []
        while self.k * self.hop < n_out:
            out.append(self._window())
        out.append(self.acc)  # the overlap of the last window, cut below
        rest = np.concatenate(out)
        return rest[: max(0, n_out - done)]


def to_pcm16(w) -> bytes:
    return (np.clip(w, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()


# ---------------------------------------------------------------- server
class Server:
    def __init__(self, synth: Synth, idle_minutes: float):
        self.synth = synth
        self.idle = idle_minutes * 60
        self.last = time.monotonic()
        self.active = 0
        self.stop = threading.Event()

    def handle(self, conn):
        self.active += 1
        try:
            req = json.loads(conn.recv_bytes(1 << 22).decode("utf-8"))
            op = req.get("op")
            if op == "ping":
                conn.send_bytes(b"P" + json.dumps({"version": VERSION, "protocol": PROTOCOL, "pid": os.getpid(),
                                                   "load_seconds": round(self.synth.load_seconds, 2),
                                                   "stress": self.synth.stress_name,
                                                   "streaming": bool(self.synth.parts)}).encode())
            elif op == "quit":
                conn.send_bytes(b"D")
                self.stop.set()
            elif op == "speak":
                self.speak(conn, req)
            else:
                conn.send_bytes(b"E" + f"unknown op {op!r}".encode())
        except (BrokenPipeError, EOFError, ConnectionError, OSError):
            pass  # the client stopped listening (that is how SAPI cancels)
        except Exception as e:  # noqa: BLE001
            log.exception("request failed")
            try:
                conn.send_bytes(b"E" + str(e).encode("utf-8", "replace"))
            except OSError:
                pass
        finally:
            self.active -= 1
            self.last = time.monotonic()
            try:
                conn.close()
            except OSError:
                pass

    def speak(self, conn, req):
        text = str(req.get("text", ""))
        speed = min(3.0, max(0.3, float(req.get("speed", 1.0))))
        voice = str(req.get("voice", "woman"))
        tags = bool(req.get("tags", False))
        t0 = time.perf_counter()
        self.synth.sync_stress()
        n = 0
        first = None
        for vi, s in self.synth.sentences(text, voice, tags):
            sent = False
            try:
                for pcm in self.synth.chunks(s, vi, speed):
                    if not sent:
                        conn.send_bytes(b"S" + s.encode("utf-8"))
                        sent = True
                    conn.send_bytes(b"A" + pcm)
                    if first is None:
                        first = time.perf_counter() - t0
                        log.debug("first audio after %.3f s", first)
            except (BrokenPipeError, EOFError, ConnectionError, OSError):
                raise  # the client stopped listening
            except Exception as e:  # noqa: BLE001 — skip (the rest of) the sentence, keep reading
                log.warning("synth failed (%s): %r", e, s[:80])
                conn.send_bytes(b"E" + str(e).encode("utf-8", "replace"))
            n += sent
        conn.send_bytes(b"D")
        log.info("spoke %d sentence(s), %d chars, first audio %.2f s, total %.2f s", n, len(text), first or 0.0,
                 time.perf_counter() - t0)

    def watchdog(self):
        while not self.stop.wait(10):
            if self.idle and self.active == 0 and time.monotonic() - self.last > self.idle:
                log.info("idle for %.0f min, exiting", self.idle / 60)
                self.stop.set()
        os._exit(0)  # leaves the blocking accept()


def default_models() -> Path:
    here = Path(__file__).resolve().parent
    for p in (here / "models", here.parents[1] / "third_party" / "bgmtts2-model"):
        if (p / "decoder.onnx").exists():
            return p
    return here / "models"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--models", type=Path, default=None, help="folder with text/decoder/stress_small .onnx")
    ap.add_argument("--threads", type=int, default=0, help="onnxruntime intra-op threads (0 = min(4, cores))")
    ap.add_argument("--idle-minutes", type=float, default=0, help="exit after this long without requests (0 = never)")
    ap.add_argument("--log", type=Path, default=Path(os.environ.get("LOCALAPPDATA", ".")) / "BGMTTS" / "host.log")
    ap.add_argument("--debug", action="store_true")
    args = ap.parse_args(argv)

    args.log.parent.mkdir(parents=True, exist_ok=True)
    handlers = [RotatingFileHandler(args.log, maxBytes=1 << 20, backupCount=2, encoding="utf-8")]
    if sys.stderr is not None:
        handlers.append(logging.StreamHandler())
    logging.basicConfig(level=logging.DEBUG if args.debug else logging.INFO, handlers=handlers,
                        format="%(asctime)s %(levelname)s %(message)s")

    address = pipe_address()
    user_sid, integrity, elevated = _token_info()
    sddl = secure_pipes(user_sid)
    if elevated or integrity >= 0x3000:
        log.warning("running elevated (integrity 0x%04x); the pipe is still open to this user's normal programs",
                    integrity)
    log.info("pipe security %s", sddl)
    try:
        listener = Listener(address, family="AF_PIPE")  # FILE_FLAG_FIRST_PIPE_INSTANCE: one host per session
    except OSError as e:
        log.info("another host is already listening on %s (%s)", address, e)
        return 0
    log.info("bgmtts host %s (pid %d) listening on %s, power throttling off: %s", VERSION, os.getpid(), address,
             no_power_throttling())
    try:
        synth = Synth(args.models or default_models(), args.threads)
    except Exception:  # noqa: BLE001
        log.exception("cannot load the models")
        return 1
    server = Server(synth, args.idle_minutes)
    threading.Thread(target=server.watchdog, daemon=True).start()
    while not server.stop.is_set():
        try:
            conn = listener.accept()
        except OSError:
            continue
        threading.Thread(target=server.handle, args=(conn,), daemon=True).start()
    return 0


if __name__ == "__main__":
    sys.exit(main())
