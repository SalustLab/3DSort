"""In-app updater: finds the latest GitHub release, downloads this platform's
asset, verifies its sha256, self-tests it and swaps it in place of the running
install. Only frozen (PyInstaller) builds install; source runs just get a link.

Install root per platform (the archive's top-level entry has the same name):
  Windows  3DSort.exe   (onefile; a running exe can be renamed)
  Linux    3DSort/      (onedir)
  macOS    3DSort.app/  (bundle)
"""
import hashlib
import json
import os
import platform as _platform
import re
import shutil
import subprocess
import sys
import tarfile
import threading
import urllib.request
import zipfile
from pathlib import Path

VERSION = "v1.4.1"
REPO = "SalustLab/3DSort"
LATEST_URL = f"https://api.github.com/repos/{REPO}/releases/latest"
UPDATE_DIR = ".3dsort-update"
# PyInstaller >= 6.10: the child unpacks itself instead of reusing our temp dir.
RESET_ENV = {"PYINSTALLER_RESET_ENVIRONMENT": "1"}

ASSET_SUFFIX = {
    ("win32", "amd64"): "-win64.zip",
    ("darwin", "arm64"): "-macos-arm64.zip",
    ("linux", "x86_64"): "-linux-x86_64.tar.gz",
}


def _parse(tag):
    m = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", tag or "")
    return tuple(map(int, m.groups())) if m else None


def is_newer(latest, current):
    a, b = _parse(latest), _parse(current)
    return bool(a and b and a > b)


def asset_for(assets, platform, machine):
    suffix = ASSET_SUFFIX.get((platform, machine.lower()))
    return next((a for a in assets if suffix and a["name"].endswith(suffix)), None)


def _request(url):
    return urllib.request.Request(url, headers={
        "User-Agent": "3DSort-updater", "Accept": "application/vnd.github+json"})


def _get_json(url):
    with urllib.request.urlopen(_request(url), timeout=5) as r:
        return json.load(r)


def verify_digest(path, digest):
    """GitHub publishes 'sha256:<hex>' per asset; no digest means no install."""
    if not digest or not digest.startswith("sha256:"):
        raise ValueError("The release asset has no sha256 digest.")
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    if h.hexdigest() != digest.split(":", 1)[1].lower():
        raise ValueError("Downloaded update does not match its sha256 digest.")


def safe_extract(archive, dest):
    archive, dest = Path(archive), Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    if archive.name.endswith(".tar.gz"):
        with tarfile.open(archive) as tf:
            tf.extractall(dest, filter="data")  # rejects traversal, absolute paths, devices
        return
    with zipfile.ZipFile(archive) as zf:
        base = dest.resolve()
        for name in zf.namelist():
            if not (dest / name).resolve().is_relative_to(base):
                raise ValueError(f"Unsafe path in update archive: {name}")
        if sys.platform == "darwin":
            # zipfile drops symlinks and exec bits the .app bundle needs
            subprocess.run(["ditto", "-x", "-k", str(archive), str(dest)], check=True)
        else:
            zf.extractall(dest)


def install_root(executable, platform):
    exe = Path(executable)
    if platform == "win32":
        return exe
    if platform == "darwin":
        return exe.parents[2]  # 3DSort.app/Contents/MacOS/3DSort
    return exe.parent


def swap(root, new_root):
    """Renames the current install to <root>.old and moves the new one in;
    puts the old one back if the move fails."""
    root, new_root = Path(root), Path(new_root)
    if not new_root.exists():
        raise FileNotFoundError(f"Update is missing {new_root.name}")
    old = root.with_name(root.name + ".old")
    _remove(old)
    root.rename(old)
    try:
        shutil.move(str(new_root), str(root))
    except OSError:
        _remove(root)
        old.rename(root)
        raise


def _remove(p):
    if p.is_dir():
        shutil.rmtree(p, ignore_errors=True)
    elif p.exists():
        try:
            p.unlink()
        except OSError:
            pass  # Windows: the old exe may still be exiting; next start retries


def cleanup(root):
    root = Path(root)
    _remove(root.with_name(root.name + ".old"))
    _remove(root.parent / UPDATE_DIR)


class Updater:
    def __init__(self, current=VERSION, platform=sys.platform, machine=None,
                 executable=sys.executable, frozen=None):
        self.current = current
        self.platform = platform
        self.machine = machine or _platform.machine()
        self.frozen = getattr(sys, "frozen", False) if frozen is None else frozen
        self.root = install_root(executable, platform)
        self.exe_rel = Path(executable).relative_to(self.root.parent) if self.frozen else None
        self.asset = None
        self.url = f"https://github.com/{REPO}/releases/latest"
        self.state, self.progress, self.error = "idle", 0.0, None
        self._new_root = None
        self._lock = threading.Lock()

    def can_install(self):
        return bool(self.frozen and self.asset and self.asset.get("digest")
                    and os.access(self.root.parent, os.W_OK))

    def check(self):
        try:
            rel = _get_json(LATEST_URL)
        except (OSError, ValueError) as e:
            return {"error": f"Update check failed: {e}"}
        latest = rel.get("tag_name", "")
        newer = is_newer(latest, self.current)
        self.url = rel.get("html_url") or self.url
        self.asset = asset_for(rel.get("assets") or [], self.platform, self.machine) if newer else None
        return {"current": self.current, "latest": latest, "newer": newer,
                "notes": rel.get("body") or "", "url": rel.get("html_url"),
                "canInstall": self.can_install()}

    def status(self):
        return {"state": self.state, "progress": round(self.progress, 3), "error": self.error}

    def start(self):
        with self._lock:
            if not self.can_install():
                return {"error": "No installable update. Run check_update first."}
            if self.state not in ("downloading", "ready"):
                self.state, self.progress, self.error = "downloading", 0.0, None
                threading.Thread(target=self._download, daemon=True).start()
        return self.status()

    def _download(self):
        work = self.root.parent / UPDATE_DIR
        try:
            _remove(work)
            work.mkdir()
            archive = work / self.asset["name"]
            total = self.asset.get("size") or 0
            with urllib.request.urlopen(_request(self.asset["browser_download_url"]),
                                        timeout=30) as r, open(archive, "wb") as f:
                done = 0
                for chunk in iter(lambda: r.read(1 << 16), b""):
                    f.write(chunk)
                    done += len(chunk)
                    if total:
                        self.progress = min(done / total, 1.0)
            verify_digest(archive, self.asset["digest"])
            safe_extract(archive, work / "new")
            new_root = work / "new" / self.root.name
            probe = subprocess.run([str(work / "new" / self.exe_rel), "--selftest"],
                                   env={**os.environ, **RESET_ENV}, capture_output=True,
                                   timeout=120)
            if probe.returncode != 0:
                raise RuntimeError("The new version failed its self-test.")
            self._new_root, self.progress, self.state = new_root, 1.0, "ready"
        except Exception as e:  # any failure leaves the current install untouched
            self.state, self.error = "error", str(e)
            _remove(work)

    def install(self):
        """Swaps the verified build in, launches it and returns; the caller exits."""
        if self.state != "ready":
            return {"error": "The update is not downloaded yet."}
        try:
            swap(self.root, self._new_root)
        except OSError as e:
            self.state, self.error = "error", f"Could not replace the app: {e}"
            return {"error": self.error}
        detach = ({"creationflags": subprocess.DETACHED_PROCESS} if self.platform == "win32"
                  else {"start_new_session": True})
        subprocess.Popen([str(self.root.parent / self.exe_rel)],
                         env={**os.environ, **RESET_ENV}, **detach)
        return {"restarting": True}
