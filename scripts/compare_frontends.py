"""Compare the JS core (core/engine.js, Node) with the upstream Python package on the same sentences.

    .venv/Scripts/python -I scripts/compare_frontends.py [core/test/sentences.txt] [--audio]

Checks: stressed text, sentence split, IPA (and with --audio the sample count per sentence). Exit 1 on any mismatch.
"""
import json
import subprocess
import sys
from pathlib import Path

from bgmtts import TTS
from bgmtts.tts import _sentences

ROOT = Path(__file__).resolve().parent.parent
args = [a for a in sys.argv[1:] if not a.startswith("--")]
audio = "--audio" in sys.argv
src = Path(args[0]) if args else ROOT / "core/test/sentences.txt"

js = json.loads(subprocess.run(["node", str(ROOT / "scripts/frontend_dump.mjs"), str(src)] + (["--audio"] if audio else []),
                               capture_output=True, check=True, encoding="utf-8").stdout)
tts = TTS(model_dir=str(ROOT / "third_party/bgmtts-model"))
bad = 0
for item in js:
    py_st = tts.stress_text(item["input"])
    py_sents = _sentences(py_st)
    errs = []
    if py_st != item["stressed"]:
        errs.append(f"  stress  py: {py_st}\n          js: {item['stressed']}")
    for i, (p, j) in enumerate(zip(py_sents, item["sentences"])):
        ipa = tts.ipa(p)
        if ipa != j["ipa"]:
            errs.append(f"  ipa[{i}] py: {ipa}\n          js: {j['ipa']}")
        if audio:
            n = len(tts._sentence(p, 1.0, 0, 1, None))
            if abs(n - j["samples"]) > 720:  # the decoder's noise source is random: the trim moves by 1-2 blocks
                errs.append(f"  samples[{i}] py: {n} js: {j['samples']}")
    if len(py_sents) != len(item["sentences"]):
        errs.append(f"  sentences py: {len(py_sents)} js: {len(item['sentences'])}")
    print(("FAIL " if errs else "ok   ") + item["input"])
    for e in errs:
        print(e)
    bad += bool(errs)
print(f"\n{len(js) - bad}/{len(js)} identical")
sys.exit(1 if bad else 0)
