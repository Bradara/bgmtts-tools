"""Assemble runtime files from third_party/ (run scripts/fetch_upstream.py first).

    python scripts/build_assets.py              # build/assets/ + build/web/
    python scripts/build_assets.py --sync-js    # also refresh core/upstream/ from the demo Space

build/assets/  flat model + data files, the layout core/engine.js expects (ASSET_FILES)
build/web/     core/ + vendor/ort/ + assets/ — a static site for core/test.html and the base of the extensions
"""
import argparse
import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TP = ROOT / "third_party"
MODEL = TP / "bgmtts-model"
DEMO = TP / "bgmtts-demo"
BUILD = ROOT / "build"

# logical name (see core/engine.js ASSET_FILES) -> source
ASSETS = {
    "text.int8.onnx": MODEL / "text.int8.onnx",
    "decoder.int8.onnx": MODEL / "decoder.int8.onnx",
    "stress_small.onnx": MODEL / "stress_small.onnx",
    "voices.json": DEMO / "models/mv5000/voices.json",
    "symbols.json": DEMO / "models/symbols.json",
    "vocab.txt": DEMO / "stress/vocab.txt",
    "lexicon.bin.gz": DEMO / "g2p/lexicon.bin.gz",
    "acronyms.json": DEMO / "g2p/acronyms.json",
    "en_bg.tsv.gz": DEMO / "g2p/en_bg.tsv.gz",
    "name_model.bin": DEMO / "g2p/name_model.bin",
    "LICENSE": MODEL / "LICENSE",
}

# upstream JS modules used unchanged by core/engine.js
UPSTREAM_JS = ["g2p/g2p_bg.js", "g2p/lexicon.js", "g2p/normalize.js", "g2p/text.js", "name_model.js", "stress.js"]

ORT_DIST = ROOT / "node_modules/onnxruntime-web/dist"
ORT_FILES = ["ort.wasm.min.mjs", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]


def copy(src: Path, dst: Path):
    if not src.exists():
        raise SystemExit(f"missing {src} — run scripts/fetch_upstream.py / npm install")
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)


def sync_js():
    out = ROOT / "core/upstream"
    for rel in UPSTREAM_JS:
        copy(DEMO / "js" / rel, out / rel)
    manifest = json.loads((TP / "manifest.json").read_text(encoding="utf-8"))
    (out / "SOURCE.md").write_text(
        "# Upstream JS (unchanged)\n\n"
        "Copied from the Hugging Face Space "
        f"[{manifest['bgmtts-demo']['repo']}](https://huggingface.co/spaces/{manifest['bgmtts-demo']['repo']}), "
        f"commit `{manifest['bgmtts-demo']['sha']}`, by **monydochev**.\n\n"
        "License: [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). Do not edit these files; "
        "refresh them with `python scripts/build_assets.py --sync-js`.\n",
        encoding="utf-8", newline="\n")
    print("synced", out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sync-js", action="store_true")
    args = ap.parse_args()
    if args.sync_js:
        sync_js()

    assets = BUILD / "assets"
    for name, src in ASSETS.items():
        copy(src, assets / name)
    print("assets ->", assets)

    web = BUILD / "web"
    if web.exists():
        shutil.rmtree(web)
    shutil.copytree(ROOT / "core", web / "core", ignore=shutil.ignore_patterns("test"))
    shutil.copytree(assets, web / "assets")
    for f in ORT_FILES:
        copy(ORT_DIST / f, web / "vendor/ort" / f)
    print("web ->", web)


if __name__ == "__main__":
    main()
