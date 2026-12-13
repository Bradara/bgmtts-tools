"""End-to-end checks of bgmtts_host.py over the named pipe (the host must be running, or use --start).

    .venv2\\Scripts\\python windows/host/test_host.py [--start] [--wav out/host.wav]
"""
import argparse
import json
import subprocess
import sys
import time
import wave
from multiprocessing.connection import Client
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
import bgmtts_host as host  # noqa: E402

FAILED = []


def check(ok, msg):
    print(("  ok   " if ok else "  FAIL ") + msg)
    if not ok:
        FAILED.append(msg)


def connect(timeout=30):
    t0 = time.monotonic()
    while True:
        try:
            return Client(host.pipe_address(), family="AF_PIPE")
        except (FileNotFoundError, OSError):
            if time.monotonic() - t0 > timeout:
                raise
            time.sleep(0.1)


def request(req):
    conn = connect()
    conn.send_bytes(json.dumps(req).encode("utf-8"))
    return conn


def speak(text, **kw):
    t0 = time.perf_counter()
    conn = request({"op": "speak", "text": text, **kw})
    pcm, sentences, errors, first = bytearray(), [], [], None
    while True:
        m = conn.recv_bytes()
        k, body = m[:1], m[1:]
        if k == b"A":
            first = first or time.perf_counter() - t0
            pcm += body
        elif k == b"S":
            sentences.append(body.decode("utf-8"))
        elif k == b"E":
            errors.append(body.decode("utf-8"))
        elif k == b"D":
            break
    conn.close()
    return bytes(pcm), sentences, errors, first, time.perf_counter() - t0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", action="store_true", help="start the host from this checkout first")
    ap.add_argument("--wav", default=str(ROOT / "out" / "host.wav"))
    ap.add_argument("--start-with", nargs=2, metavar=("PYTHON", "HOST_PY"), help="start this interpreter + host script")
    args = ap.parse_args()

    proc = None
    cmd = [sys.executable, str(HERE / "bgmtts_host.py")] if args.start else args.start_with
    if cmd:
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        t0 = time.perf_counter()
        conn = request({"op": "ping"})
        reply = conn.recv_bytes()
        conn.close()
        info = json.loads(reply[1:])
        check(reply[:1] == b"P" and info["protocol"] == host.PROTOCOL,
              f"ping after {time.perf_counter() - t0:.1f} s: {info}")

        pcm, ss, errs, first, total = speak("[жена] Здравейте! Днес е 28 ноември 2026 г. Това е проверка на SAPI host-а.",
                                             voice="man")
        secs = len(pcm) / 2 / host.SR
        check(secs > 3 and not errs, f"speak: {len(ss)} sentences, {secs:.2f} s audio, first {first:.2f} s, "
              f"total {total:.2f} s ({secs / total:.1f}x)")
        check(ss and ss[0].startswith("жена"), "tags off by default: '[жена]' is read as the word, not a voice switch")
        if args.start_with:  # the packaged host has the split decoder: streaming must be on
            check(info.get("streaming") is True, "streaming decoder on (decoder_prosody + decoder_gen)")
        fast, _, errs, first_fast, _ = speak("Това е проверка на бързото четене за екранни четци.", speed=2.5)
        check(not errs and 0 < len(fast) < len(pcm), f"speed 2.5 (streamed WSOLA): {len(fast) / 2 / host.SR:.2f} s "
              f"audio, first {first_fast:.2f} s")
        Path(args.wav).parent.mkdir(parents=True, exist_ok=True)
        with wave.open(args.wav, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(host.SR); w.writeframes(pcm)
        print(f"       -> {args.wav}")

        _, ss, _, _, total = speak("а" * 5000)
        check(len(ss) >= 20 and max(map(len, ss)) <= 250, f"5000 chars without punctuation -> {len(ss)} pieces of <= 250, {total:.1f} s")

        _, ss, errs, _, _ = speak("[мъж] Добър ден. [жена] Здравейте.", tags=True)
        check(len(ss) == 2 and not any("[" in s for s in ss), f"tags=True switches voices: {ss}")
        _, ss, errs, _, _ = speak("[мъж2] Добър ден. [жена2] Здравейте.", tags=True)
        check(len(ss) == 2 and not errs, f"tags=True with the bgmtts2 voices [мъж2] / [жена2]: {ss}")
        for v in ("woman2", "man2", "woman3"):
            pcm2, _, errs, _, _ = speak("Проверка на новия глас.", voice=v)
            check(len(pcm2) > host.SR and not errs, f"voice {v}: {len(pcm2) / 2 / host.SR:.2f} s audio {errs}")

        fuzz = ["Език C++ и C#.", "Это русский текст.", "Україні ґанок.", "Ђорђе.", "2+2=4", "Стрес̀.", "+",
                "Мѐжду̀ ду̀мите", "дво\u0300ета\u0300жен м+уз+ика", "според\u0331 мен", "x\u0331 \u0331а", "+у\u0301", "кро\u0301ул. ок.", "😀 ©®™", "\x07\x00", "", "   ", "a" * 5000]
        bad = []
        for f in fuzz:
            _, _, errs, _, _ = speak(f)
            if errs:
                bad.append((f[:20], errs[:1]))
        check(not bad, f"fuzz inputs without errors ({len(fuzz)}): {bad}")

        # sanitize must match core/engine.js
        js = subprocess.run(["node", "-e", "import('./core/engine.js').then(({sanitize})=>"
                             "process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).map(sanitize))))",
                             json.dumps(fuzz[:14])], cwd=ROOT, capture_output=True, encoding="utf-8")
        py = [host.sanitize(f) for f in fuzz[:14]]
        check(js.returncode == 0 and json.loads(js.stdout) == py, "sanitize: Python == JS")

        # cancel: close the pipe after the first audio, then the host must still answer
        conn = request({"op": "speak", "text": "Първо изречение. " * 30})
        while conn.recv_bytes()[:1] != b"A":
            pass
        conn.close()
        t0 = time.perf_counter()
        conn = request({"op": "ping"})
        conn.recv_bytes()
        conn.close()
        check(time.perf_counter() - t0 < 2, f"cancel by closing the pipe; next request answered in {time.perf_counter() - t0:.2f} s")
    finally:
        if proc:
            try:
                conn = request({"op": "quit"})
                conn.recv_bytes()
                conn.close()
            except OSError:
                pass
            proc.wait(10)
    print("FAILED" if FAILED else "OK")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
