"""Updater: release discovery, download verification and the in-place swap."""
import hashlib
import io
import tarfile
import zipfile

import pytest

from core import updater


def test_is_newer_compares_numerically():
    assert updater.is_newer("v1.10.0", "v1.9.3")
    assert updater.is_newer("v1.4.2", "v1.4.1")
    assert not updater.is_newer("v1.4.1", "v1.4.1")
    assert not updater.is_newer("v1.4.0", "v1.4.1")
    assert not updater.is_newer("nightly", "v1.4.1")


@pytest.mark.parametrize("platform, machine, suffix", [
    ("win32", "AMD64", "-win64.zip"),
    ("darwin", "arm64", "-macos-arm64.zip"),
    ("linux", "x86_64", "-linux-x86_64.tar.gz"),
])
def test_asset_for_platform(platform, machine, suffix):
    assets = [{"name": f"3DSort-v1.5.0{s}"} for s in
              ("-win64.zip", "-macos-arm64.zip", "-linux-x86_64.tar.gz")]
    assert updater.asset_for(assets, platform, machine)["name"] == f"3DSort-v1.5.0{suffix}"


def test_asset_for_unsupported_platform_is_none():
    assert updater.asset_for([{"name": "3DSort-v1.5.0-win64.zip"}], "linux", "aarch64") is None


def release(tag="v9.0.0", digest=None, body="notes"):
    return {"tag_name": tag, "body": body, "html_url": f"https://github.com/x/{tag}",
            "assets": [{"name": f"3DSort-{tag}-win64.zip", "size": 3,
                        "browser_download_url": "https://example/a.zip",
                        "digest": digest}]}


def test_check_reports_newer_release(monkeypatch):
    monkeypatch.setattr(updater, "_get_json", lambda url: release())
    r = updater.Updater(current="v1.4.1", platform="win32", machine="AMD64").check()
    assert r["newer"] and r["latest"] == "v9.0.0" and r["notes"] == "notes"
    assert r["current"] == "v1.4.1" and r["url"].endswith("v9.0.0")


def test_check_network_error_is_reported_not_raised(monkeypatch):
    def boom(url):
        raise OSError("offline")
    monkeypatch.setattr(updater, "_get_json", boom)
    assert "error" in updater.Updater(current="v1.4.1").check()


def test_verify_digest_accepts_match_and_rejects_mismatch_or_missing(tmp_path):
    f = tmp_path / "a.zip"
    f.write_bytes(b"abc")
    good = "sha256:" + hashlib.sha256(b"abc").hexdigest()
    updater.verify_digest(f, good)
    with pytest.raises(ValueError):
        updater.verify_digest(f, "sha256:" + "0" * 64)
    with pytest.raises(ValueError):
        updater.verify_digest(f, None)


def test_safe_extract_zip_rejects_traversal(tmp_path):
    z = tmp_path / "evil.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.writestr("../escape.txt", "x")
    with pytest.raises(ValueError):
        updater.safe_extract(z, tmp_path / "out")
    assert not (tmp_path / "escape.txt").exists()


def test_safe_extract_tar_rejects_traversal(tmp_path):
    t = tmp_path / "evil.tar.gz"
    with tarfile.open(t, "w:gz") as tf:
        info = tarfile.TarInfo("../escape.txt")
        info.size = 1
        tf.addfile(info, io.BytesIO(b"x"))
    with pytest.raises(Exception):
        updater.safe_extract(t, tmp_path / "out")
    assert not (tmp_path / "escape.txt").exists()


def test_safe_extract_zip_ok(tmp_path):
    z = tmp_path / "ok.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.writestr("3DSort.exe", "new")
    updater.safe_extract(z, tmp_path / "out")
    assert (tmp_path / "out" / "3DSort.exe").read_text() == "new"


def test_swap_replaces_root_and_keeps_old(tmp_path):
    root = tmp_path / "3DSort"
    (root / "_internal").mkdir(parents=True)
    (root / "3DSort").write_text("old")
    new = tmp_path / ".3dsort-update" / "x" / "3DSort"
    new.mkdir(parents=True)
    (new / "3DSort").write_text("new")
    updater.swap(root, new)
    assert (root / "3DSort").read_text() == "new"
    assert (tmp_path / "3DSort.old" / "3DSort").read_text() == "old"


def test_swap_rolls_back_when_new_root_missing(tmp_path):
    root = tmp_path / "3DSort.exe"
    root.write_text("old")
    with pytest.raises(OSError):
        updater.swap(root, tmp_path / "missing" / "3DSort.exe")
    assert root.read_text() == "old"


def test_cleanup_removes_leftovers(tmp_path):
    root = tmp_path / "3DSort.exe"
    root.write_text("cur")
    (tmp_path / "3DSort.exe.old").write_text("old")
    (tmp_path / ".3dsort-update").mkdir()
    updater.cleanup(root)
    assert root.exists()
    assert not (tmp_path / "3DSort.exe.old").exists()
    assert not (tmp_path / ".3dsort-update").exists()


def test_install_root_per_platform(tmp_path):
    assert updater.install_root(tmp_path / "3DSort.exe", "win32") == tmp_path / "3DSort.exe"
    exe = tmp_path / "3DSort" / "3DSort"
    assert updater.install_root(exe, "linux") == tmp_path / "3DSort"
    mac = tmp_path / "3DSort.app" / "Contents" / "MacOS" / "3DSort"
    assert updater.install_root(mac, "darwin") == tmp_path / "3DSort.app"


def test_not_frozen_cannot_install(monkeypatch):
    monkeypatch.setattr(updater, "_get_json", lambda url: release(digest="sha256:" + "0" * 64))
    r = updater.Updater(current="v1.4.1", platform="win32", machine="AMD64").check()
    assert r["newer"] and r["canInstall"] is False


def test_start_without_check_is_an_error():
    assert "error" in updater.Updater(current="v1.4.1").start()


# ---- Api (mock) -------------------------------------------------------------
import json  # noqa: E402

from app import build_api  # noqa: E402


def test_state_exposes_version_and_mode():
    st = build_api(mock=True).get_state()
    assert st["version"] == updater.VERSION and st["updateMode"] == "manual"


def test_set_update_mode_persists_to_settings():
    api = build_api(mock=True)
    assert api.set_update_mode("auto") == {"updateMode": "auto"}
    saved = json.loads((api.workdir.parent / "settings.json").read_text(encoding="utf-8"))
    assert saved["update_mode"] == "auto"
    assert "error" in api.set_update_mode("sometimes")


def test_install_refused_while_changes_are_staged():
    api = build_api(mock=True)
    api.get_state()
    api.folder_create()
    assert "staged" in api.install_update()["error"]
