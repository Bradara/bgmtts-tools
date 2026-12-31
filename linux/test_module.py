"""End-to-end checks of the Speech Dispatcher module over its protocol (plays nothing, needs no speech-dispatcher).

    ~/.local/share/bgmtts-speechd/venv/bin/python linux/test_module.py [--installed] [--wav out/linux.wav]

Runs linux/sd_bgmtts.py of this checkout, or with --installed the installed module.
"""
import argparse
import os
import subprocess
import sys
import time
import wave
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import sd_bgmtts as mod  # noqa: E402

FAILED = []


def check(ok, msg):
    print(("  ok   " if ok else "  FAIL ") + msg)
    if not ok:
        FAILED.append(msg)


class Server:
    """The server side of the protocol."""

    def __init__(self, cmd):
        self.p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

    def write(self, s):
        self.p.stdin.write(s.encode("utf-8"))
        self.p.stdin.flush()

    def read(self):
        """One message: all lines up to the one with a space after the code."""
        lines = []
        while True:
            ln = self.p.stdout.readline()
            if not ln:
                raise EOFError(lines)
            lines.append(ln[:-1])
            if ln[3:4] == b" ":
                return lines

    def ask(self, s):
        self.write(s)
        return self.read()

    def set(self, **kw):
        assert self.ask("SET\n")[0].startswith(b"203")
        return self.ask("".join(f"{k}={v}\n" for k, v in kw.items()) + ".\n")[-1]

    def speak(self, text, kind="SPEAK", halt=None, halt_after=1):
        """-> (pcm, marks with their position in samples, final event, seconds to the first audio)"""
        t0 = time.perf_counter()
        assert self.ask(kind + "\n")[0].startswith(b"202")
        r = self.ask("\n".join("." + x if x.startswith(".") else x for x in text.split("\n")) + "\n.\n")
        if not r[0].startswith(b"200"):
            return b"", [], r[0].decode(), None
        pcm, marks, first, n, begun = bytearray(), [], None, 0, False
        while True:
            m = self.read()
            code = m[-1][:3]
            if code == b"701":
                begun = True
            elif code == b"705":
                first = first or time.perf_counter() - t0
                head, _, body = m[-2].partition(b"\0")
                assert head == b"705-AUDIO"
                raw, i = bytearray(), 0
                while i < len(body):
                    if body[i] == 0x7D:
                        raw.append(body[i + 1] ^ 0x20)
                        i += 1
                    else:
                        raw.append(body[i])
                    i += 1
                assert len(raw) == 2 * int(m[3].split(b"=")[1]), "num_samples"
                pcm += raw
                n += 1
                if halt and n == halt_after:
                    self.write(halt + "\n")
            elif code == b"700":
                marks.append((m[0][4:].decode(), len(pcm) // 2))
            else:
                assert begun and code in (b"702", b"703", b"704"), m
                return bytes(pcm), marks, m[-1].decode(), first


def same(a: bytes, b: bytes) -> bool:
    """The same voice and text: the model adds a little noise, so two readings are close, never equal."""
    x, y = (np.frombuffer(p, "<i2").astype(float) for p in (a, b))
    return len(x) == len(y) and np.sqrt(((x - y) ** 2).mean()) < 0.2 * np.sqrt((x ** 2).mean())


def marked(text):
    """Like insert_index_marks() of the server."""
    out, n = "", 0
    for i, c in enumerate(text):
        out += {"<": "&lt;", ">": "&gt;", "&": "&amp;"}.get(c, c)
        if c in ".?!" and text[i + 1:i + 2].isspace():
            out += f'<mark name="__spd_{n}"/>'
            n += 1
    return f"<speak>{out}</speak>"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--installed", action="store_true")
    ap.add_argument("--wav", default=str(HERE.parent / "out" / "linux.wav"))
    args = ap.parse_args()
    data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    cmd = [str(data / "bgmtts-speechd" / "sd_bgmtts")] if args.installed else [sys.executable, str(HERE / "sd_bgmtts.py")]

    print("text")
    seg = mod.segments(marked("Това е първото изречение. Роден е на 5 май 1876 г. в Калофер. Проф. Иванов каза: „Елате "
                              "насам!“ И ние отидохме при него."))
    check([len(m) for _, m in seg] == [1, 2, 1] or len(seg) == 3, f"no cut after 'г.' and 'Проф.': {seg}")
    check(sum(len(m) for _, m in seg) == marked("Това е първото изречение. Роден е на 5 май 1876 г. в Калофер. Проф. "
          "Иванов каза: „Елате насам!“ И ние отидохме при него.").count("<mark"), "no mark is lost")
    check(mod.segments("<speak>a &lt;b&gt; &amp;amp; c</speak>") == [("a <b> &amp; c", [])], "entities, once")
    check(abs(mod.speed_of(100) - 2.5) < 1e-9 and mod.speed_of(0) == 1 and mod.speed_of(-100) == 0.5, "rate -> speed")

    print("module")
    s = Server(cmd)
    t0 = time.perf_counter()
    r = s.ask("INIT\n")
    check(r[-1].startswith(b"299"), f"INIT after {time.perf_counter() - t0:.2f} s: {r[0].decode()}")
    s.ask("AUDIO\n")
    check(s.ask("audio_output_method=pulse\n.\n")[0].startswith(b"303"), "only server audio")
    s.ask("AUDIO\n")
    check(s.ask("audio_output_method=server\n.\n")[0].startswith(b"203"), "server audio")
    s.ask("LOGLEVEL\n")
    check(s.ask("log_level=3\n.\n")[0].startswith(b"203"), "log level")
    check(len(s.ask("LIST VOICES\n")) == 6 and len(s.ask("LIST VOICES bg\n")) == 6
          and len(s.ask("LIST VOICES en\n")) == 1, "five voices, for bg only")
    check(s.ask("FOO\n")[0].startswith(b"300"), "unknown command")

    text = marked("Здравейте! Днес е 16 декември 2026 г. и това е проверка на гласа. Чува ли се добре? Надявам се, че да.")
    s.set(rate=0, volume=100, voice="male1", synthesis_voice="BGMTTS Симона 3")
    pcm, marks, end, first = s.speak(text)
    secs = len(pcm) / 2 / mod.SR
    check(secs > 5 and end == "702 END", f"speak: {secs:.2f} s audio, first after {first:.2f} s (models loaded), {end}")
    check([m for m, _ in marks] == [f"__spd_{i}" for i in range(text.count("<mark"))] and 0 < marks[-1][1] <= len(pcm) // 2,
          f"index marks in order: {marks}")
    Path(args.wav).parent.mkdir(parents=True, exist_ok=True)
    with wave.open(args.wav, "wb") as w:
        w.setnchannels(1), w.setsampwidth(2), w.setframerate(mod.SR), w.writeframes(pcm)
    print(f"       -> {args.wav}")

    _, _, _, first = s.speak(text)
    check(first < 0.5, f"models stay loaded: first audio after {first:.2f} s")
    s.set(rate=100)
    fast, _, end, _ = s.speak(text)
    check(0.3 < len(fast) / len(pcm) < 0.5, f"rate 100: {len(fast) / 2 / mod.SR:.2f} s audio")
    s.set(rate=0, volume=-100)
    quiet, _, _, _ = s.speak("Тихо.")
    check(quiet and not any(quiet), "volume -100 is silence")
    s.set(volume=100)
    res = {}
    for name, _, _ in mod.VOICES:
        s.set(synthesis_voice=name)
        res[name] = s.speak("Проверка на гласа.")[0]
    names = list(res)
    check(all(res.values()) and not any(same(res[a], res[b]) for a in names for b in names if a < b),
          "five different voices by name")
    s.set(synthesis_voice="NULL", voice="female3")
    check(same(s.speak("Проверка на гласа.")[0], res["BGMTTS Симона 3"]), "voice by type (female3)")

    long = marked("Това е едно доста дълго изречение, което се повтаря много пъти. " * 40)
    for cmd_, want in (("STOP", "703 STOP"), ("PAUSE", "704 PAUSE")):
        pcm2, _, end, _ = s.speak(long, halt=cmd_, halt_after=5)
        check(end == want and len(pcm2) < mod.SR * 2 * 15, f"{cmd_}: {end} after {len(pcm2) / 2 / mod.SR:.1f} s audio")
    s.write("STOP\n")
    check(s.speak("Още съм тук.")[2] == "702 END", "a late STOP does no harm")

    check(len(s.speak("ж", "CHAR")[0]) > 0 and len(s.speak("space", "CHAR")[0]) > 0, "CHAR")
    check(len(s.speak("shift_a", "KEY")[0]) > 0, "KEY")
    check(s.speak("bell", "SOUND_ICON")[2].startswith("301"), "SOUND_ICON is refused")
    bad = [t for t in ("<speak></speak>", "...", "?!", "Език C++ & <b>.", "Это русский текст.", "😀", "a" * 3000,
                       ".точка в началото\n.\nкрай", "<speak>Ела! <mark name=\"x\"/>“</speak>")
           if s.speak(t)[2] != "702 END"]
    check(not bad, f"odd texts end normally: {bad}")
    check(s.ask("QUIT\n")[0].startswith(b"210") and s.p.wait(5) == 0, "QUIT")

    print(f"\n{len(FAILED)} failed" if FAILED else "\nall ok")
    return bool(FAILED)


if __name__ == "__main__":
    sys.exit(main())
