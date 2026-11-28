"""Source archive for the AMO review (web-ext sign --upload-source-code): dist/bgmtts-source-<version>.zip.

    python -I scripts/source_zip.py
Only hand-written sources: no models, no third_party/, build/, dist/, node_modules/.
"""
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOP = ["README.md", "LICENSE", "package.json", "package-lock.json", ".gitignore"]
DIRS = ["core", "extensions", "scripts", "windows"]
EXT = {".js", ".mjs", ".json", ".html", ".css", ".md", ".txt", ".png", ".svg", ".py", ".ps1", ".iss",
       ".cpp", ".def", ".rc"}
SKIP = {"build", "dist", "node_modules", "__pycache__", "out", ".venv"}


def files():
    for name in TOP:
        yield ROOT / name
    for d in DIRS:
        for p in sorted((ROOT / d).rglob("*")):
            rel = p.relative_to(ROOT)
            if p.is_file() and not SKIP.intersection(rel.parts) and (p.suffix in EXT or p.name == "CMakeLists.txt"):
                yield p


def main():
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    out = ROOT / "dist" / f"bgmtts-source-{version}.zip"
    n = 0
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for p in files():
            z.write(p, p.relative_to(ROOT).as_posix())
            n += 1
    print(f"{out.relative_to(ROOT)} {n} files {out.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
