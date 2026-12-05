"""Download the upstream bgmtts files from Hugging Face into third_party/.

    python scripts/fetch_upstream.py            # small stress model only (default)
    python scripts/fetch_upstream.py --all      # also stress base/large (~340 MB)
    python scripts/fetch_upstream.py --latest   # newest upstream commit instead of PINS (then update PINS)

Sources (MIT, author: monydochev):
    model: https://huggingface.co/monydochev/bgmtts
    demo:  https://huggingface.co/spaces/monydochev/bgmtts-demo
    model: https://huggingface.co/monydochev/bgmtts2
    demo:  https://huggingface.co/spaces/monydochev/bgmtts2-demo
"""
import argparse
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEST = ROOT / "third_party"
REPOS = {
    "bgmtts-model": ("models", "monydochev/bgmtts"),
    "bgmtts-demo": ("spaces", "monydochev/bgmtts-demo"),
    "bgmtts2-model": ("models", "monydochev/bgmtts2"),
    "bgmtts2-demo": ("spaces", "monydochev/bgmtts2-demo"),
}
# Upstream commits the builds use: a new upstream commit changes the models (and file names), so it is taken only on
# purpose (--latest, then update these and test). None = newest.
PINS = {
    "bgmtts-model": "73524e0d038183ffaa42dafb7c8c803437c924a5",
    "bgmtts-demo": "89d41c1447c300319a91bfb5a2e6f5be74cb01a1",
    "bgmtts2-model": "88f1383a4b19dddf5bfc75f0fefe67224e1456cc",
    "bgmtts2-demo": "5203fe07933d64268274776ebaa48bb96e7ada0c",
}
BIG = ("stress_base", "stress_large", "stress/base.", "stress/large.")


def get_json(url):
    with urllib.request.urlopen(url) as r:
        return json.load(r)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="include large stress models")
    ap.add_argument("--latest", action="store_true", help="newest upstream commits instead of PINS")
    args = ap.parse_args()

    manifest = {}
    for local, (kind, repo) in REPOS.items():
        pin = None if args.latest else PINS.get(local)
        rev = f"/revision/{pin}" if pin else ""
        info = get_json(f"https://huggingface.co/api/{kind}/{repo}{rev}?blobs=true")
        manifest[local] = {"repo": repo, "kind": kind, "sha": info["sha"]}
        prefix = "spaces/" if kind == "spaces" else ""
        for s in info["siblings"]:
            name = s["rfilename"]
            if not args.all and name.startswith(BIG):
                continue
            out = DEST / local / name
            lfs = s.get("lfs")
            if out.exists() and out.stat().st_size == s["size"] and (
                not lfs or sha256(out) == lfs["sha256"]
            ):
                print(f"  ok    {local}/{name}")
                continue
            out.parent.mkdir(parents=True, exist_ok=True)
            url = f"https://huggingface.co/{prefix}{repo}/resolve/{info['sha']}/{name}"
            print(f"  get   {local}/{name} ({s['size'] / 1e6:.1f} MB)")
            tmp = out.with_suffix(out.suffix + ".part_dl")
            urllib.request.urlretrieve(url, tmp)
            if lfs and sha256(tmp) != lfs["sha256"]:
                tmp.unlink()
                sys.exit(f"sha256 mismatch: {name}")
            tmp.replace(out)
    (DEST / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print("done ->", DEST)


if __name__ == "__main__":
    main()
