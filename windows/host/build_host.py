"""Assemble the installable Windows tree (no admin rights needed to build):

    build/win/root/
      x64/bgmtts_sapi.dll, x86/bgmtts_sapi.dll        (windows/sapi-engine/build.ps1)
      host/bgmtts_host.py
      host/models/  text.int8.onnx decoder.int8.onnx decoder_prosody/gen.int8.onnx stress_small.onnx LICENSE
      host/python/  Python embeddable package + Lib/site-packages (bgmtts, onnxruntime, numpy)
      LICENSE

    python scripts/build_assets.py && powershell -File windows/sapi-engine/build.ps1
    .venv\\Scripts\\python -I windows/host/build_host.py [--check]

--check runs the packaged host once (embedded Python) and synthesizes a sentence through the pipe.
"""
import argparse
import hashlib
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "build" / "win" / "root"
CACHE = ROOT / "build" / "win" / "cache"

PY_VERSION = "3.13.17"
PY_TAG = "313"
PY_URL = f"https://www.python.org/ftp/python/{PY_VERSION}/python-{PY_VERSION}-embed-amd64.zip"
# sha256 of the file above, recorded when this version was first downloaded (python.org publishes the same)
PY_SHA256 = "9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38"

WHEELS = ["onnxruntime==1.32.0", "numpy==2.5.5"]
BGMTTS_WHEEL = ROOT / "third_party" / "bgmtts-model" / "bgmtts-0.3.0-py3-none-any.whl"
MODELS = ["text.int8.onnx", "decoder.int8.onnx", "stress_small.onnx", "LICENSE"]
# the split decoder for streaming (only the host uses it; not in build/assets, which goes into the extensions)
HOST_MODELS = ["decoder_prosody.int8.onnx", "decoder_gen.int8.onnx"]


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def fetch_python() -> Path:
    CACHE.mkdir(parents=True, exist_ok=True)
    z = CACHE / Path(PY_URL).name
    if not z.exists():
        print("download", PY_URL)
        urllib.request.urlretrieve(PY_URL, z)
    got = sha256(z)
    if PY_SHA256 == "PIN_ME":
        print(f"PY_SHA256 not pinned yet; downloaded file has sha256 {got}")
    elif got != PY_SHA256:
        z.unlink()
        sys.exit(f"sha256 mismatch for {z.name}: {got}")
    return z


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()

    for d in ("x64", "x86"):
        if not (ROOT / "build/win/sapi" / d / "bgmtts_sapi.dll").exists():
            sys.exit(f"missing build/win/sapi/{d}/bgmtts_sapi.dll — run windows/sapi-engine/build.ps1")
    if OUT.exists():
        shutil.rmtree(OUT)
    host = OUT / "host"
    py = host / "python"
    py.mkdir(parents=True)

    with zipfile.ZipFile(fetch_python()) as z:
        z.extractall(py)
    # the ._pth file fixes sys.path of the embedded interpreter: stdlib zip, its folder, site-packages
    (py / f"python{PY_TAG}._pth").write_text(f"python{PY_TAG}.zip\n.\nLib\\site-packages\n", encoding="utf-8")
    # the host runs as bgmtts-host.exe (a copy of pythonw.exe): recognizable in Task Manager, and the installer
    # can stop exactly this process before an update or uninstall
    shutil.copy2(py / "pythonw.exe", py / "bgmtts-host.exe")
    site = py / "Lib" / "site-packages"
    pip = [sys.executable, "-m", "pip", "install", "--quiet", "--no-deps", "--no-compile", "--target", str(site)]
    subprocess.run(pip + ["--only-binary=:all:", "--platform", "win_amd64", "--python-version", PY_VERSION[:4],
                          "--implementation", "cp", *WHEELS], check=True)
    subprocess.run(pip + [str(BGMTTS_WHEEL)], check=True)
    # not needed at run time
    for junk in ("bin", "onnxruntime/tools", "onnxruntime/transformers", "onnxruntime/quantization",
                 "onnxruntime/datasets", "numpy/tests", "numpy/_core/tests", "numpy/f2py", "numpy/typing/tests"):
        shutil.rmtree(site / junk, ignore_errors=True)
    # the host has no network or database code: drop OpenSSL and SQLite (~9 MB); hashlib falls back to built-ins
    for f in ("libcrypto-3.dll", "libssl-3.dll", "_ssl.pyd", "_hashlib.pyd", "sqlite3.dll", "_sqlite3.pyd"):
        (py / f).unlink(missing_ok=True)

    shutil.copy2(ROOT / "windows/host/bgmtts_host.py", host / "bgmtts_host.py")
    (host / "models").mkdir()
    for m in MODELS:
        shutil.copy2(ROOT / "build/assets" / m, host / "models" / m)
    for m in HOST_MODELS:
        shutil.copy2(ROOT / "third_party/bgmtts-model" / m, host / "models" / m)
    for d in ("x64", "x86"):
        (OUT / d).mkdir()
        shutil.copy2(ROOT / "build/win/sapi" / d / "bgmtts_sapi.dll", OUT / d / "bgmtts_sapi.dll")
    shutil.copy2(ROOT / "LICENSE", OUT / "LICENSE")
    size = sum(f.stat().st_size for f in OUT.rglob("*") if f.is_file())
    print(f"-> {OUT} ({size / 1e6:.0f} MB)")

    if args.check:
        # import test with the embedded interpreter (no site, no user packages)
        code = ("import bgmtts, onnxruntime, numpy, multiprocessing.connection, sys; "
                "print('embedded', sys.version.split()[0], 'onnxruntime', onnxruntime.__version__, 'numpy', numpy.__version__)")
        subprocess.run([str(py / "python.exe"), "-c", code], check=True)
        # full round trip: the test client starts the packaged host, on a pipe of its own so that an installed,
        # running host does not get in the way
        env_py = str(py / "bgmtts-host.exe")
        env = {**os.environ, "BGMTTS_PIPE": rf"\\.\pipe\bgmtts-check-{os.getpid()}"}
        r = subprocess.run([sys.executable, "-I", str(ROOT / "windows/host/test_host.py"), "--start-with", env_py,
                            str(host / "bgmtts_host.py")], text=True, env=env)
        sys.exit(r.returncode)


if __name__ == "__main__":
    main()
