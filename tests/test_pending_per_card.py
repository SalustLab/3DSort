"""A pending NAND inject belongs to the card it was written for.

Up to v1.4.1 the marker was a single workdir file: write card A with a system
layout change, switch to card B, and B showed "NAND inject pending" for A's
payload. Cancel or Mark as done on B then dropped A's pending inject, and A's
next import read the pre-inject dump as if the inject never happened.
"""
import json
from pathlib import Path

import pytest

from app import Api, build_api

SETTINGS = "n:0"   # System Settings, home pos 0
FOLDER = "f:0"     # "Homebrew" tile, home pos 9


def second_card(api, id1="2" * 32):
    """Another SD card used in the same console: same id0, its own id1."""
    sd = Path(api.sd_root).parent / f"sd-{id1[:4]}"
    (sd / "Nintendo 3DS" / ("0" * 32) / id1 / "extdata" / "00000000" / "0000008f").mkdir(parents=True)
    return sd


def write_launcher_change(api):
    api.get_state()
    api.swap_items(SETTINGS, FOLDER)
    st = api.write_sd()
    assert st["pendingInject"] is not None
    return st


def test_pending_inject_is_not_shown_on_another_card():
    api = build_api(mock=True)
    card_a = Path(api.sd_root)
    write_launcher_change(api)
    st = api.set_sd_root(str(second_card(api)))
    assert "error" not in st
    assert st["pendingInject"] is None
    st = api.set_sd_root(str(card_a))
    assert st["pendingInject"] is not None


def test_another_card_cannot_cancel_or_confirm_the_pending_inject():
    api = build_api(mock=True)
    card_a = Path(api.sd_root)
    write_launcher_change(api)
    api.set_sd_root(str(second_card(api)))
    assert "No pending inject" in api.cancel_inject()["error"]
    api.confirm_inject()   # nothing pending on this card: must not touch card A's
    st = api.set_sd_root(str(card_a))
    assert st["pendingInject"] is not None
    assert (card_a / "3DSort" / "homemenu_save_new.bin").is_file()


def test_each_card_keeps_its_own_pending_inject():
    api = build_api(mock=True)
    first = write_launcher_change(api)["pendingInject"]
    api.set_sd_root(str(second_card(api)))
    assert api.get_state()["pendingInject"] is None
    a_marker = api.workdir / "pending_inject" / f"{'0' * 32}_{'1' * 32}.json"
    assert a_marker.is_file()
    assert json.loads(a_marker.read_text(encoding="utf-8"))["sha"] == first["sha"]
    assert not (api.workdir / "pending_inject" / f"{'0' * 32}_{'2' * 32}.json").exists()


def test_legacy_marker_is_adopted_only_by_its_own_card():
    api = build_api(mock=True)
    card_a = Path(api.sd_root)
    write_launcher_change(api)
    # Recreate the v1.4.0 layout: one shared marker in the workdir.
    marker = api._pending_path()
    legacy = api.workdir / "pending_inject.json"
    marker.replace(legacy)
    card_b = second_card(api)
    st = api.set_sd_root(str(card_b))
    assert st["pendingInject"] is None
    assert legacy.exists(), "another card must leave the old marker for its owner"
    st = api.set_sd_root(str(card_a))
    assert st["pendingInject"] is not None
    assert not legacy.exists()


def test_legacy_marker_with_a_stale_payload_is_not_adopted():
    api = build_api(mock=True)
    write_launcher_change(api)
    marker = api._pending_path()
    legacy = api.workdir / "pending_inject.json"
    info = json.loads(marker.read_text(encoding="utf-8"))
    marker.unlink()
    legacy.write_text(json.dumps({**info, "sha": "00" * 32}), encoding="utf-8")
    assert api.import_sd()["pendingInject"] is None
    assert legacy.exists()


@pytest.mark.parametrize("closer", ["cancel_inject", "confirm_inject"])
def test_failed_card_import_cannot_touch_previous_pending(closer):
    api = build_api(mock=True)
    write_launcher_change(api)
    marker = api._pending_path()
    before = marker.read_bytes()
    payload = Path(api.sd_root) / "3DSort" / "homemenu_save_new.bin"
    raw = payload.read_bytes()
    invalid = Path(api.sd_root).parent / "invalid"
    (invalid / "Nintendo 3DS").mkdir(parents=True)
    with pytest.raises(FileNotFoundError, match="HOME menu extdata"):
        api.set_sd_root(str(invalid))
    assert api._pending_inject_info() is None
    assert api._candidates == []
    if closer == "confirm_inject":
        with pytest.raises(FileNotFoundError):
            api.confirm_inject()
    else:
        assert "No pending inject" in api.cancel_inject()["error"]
    assert marker.read_bytes() == before
    assert payload.read_bytes() == raw


@pytest.mark.parametrize("action", ["restore", "complete"])
@pytest.mark.parametrize("foreign_legacy", [False, True])
def test_legacy_transaction_recovery(action, foreign_legacy, monkeypatch):
    import shutil
    api = build_api(mock=True)
    api.get_state()
    legacy = api.workdir / "pending_inject.json"
    # v1.4.1 used this global path both for snapshots and publication.
    with monkeypatch.context() as old:
        old.setattr(api, "_pending_path", lambda: legacy)
        write_launcher_change(api)
        base_marker = legacy.read_bytes()
        payload = Path(api.sd_root) / "3DSort" / "homemenu_save_new.bin"
        base_payload = payload.read_bytes()
        script = Path(api.sd_root) / "gm9" / "scripts" / "3DSort_inject.gm9"
        base_script = script.read_bytes()
        api.swap_items(SETTINGS, FOLDER)
        copy = shutil.copy2

        def interrupt(src, dst, *args, **kwargs):
            if Path(dst) == legacy:
                raise OSError("removed before legacy marker publication")
            return copy(src, dst, *args, **kwargs)

        old.setattr(shutil, "copy2", interrupt)
        assert "interrupted" in api.write_sd()["error"]
    if foreign_legacy:
        legacy.write_text(json.dumps({"sha": "ff" * 32}))
    legacy_before = legacy.read_bytes()
    restarted = Api(api.save3ds, api.sd_root, api.workdir, api.backups,
                    container=api.container_path)
    assert restarted.get_state()["recovery"]
    tx = api.workdir / "transaction"
    desired_marker = (tx / "payload" / "pending_inject.json").read_bytes()
    desired_payload = (tx / "payload" / "3DSort" / payload.name).read_bytes()
    result = restarted.recover_write(action)
    assert "error" not in result, result
    assert result["recovery"] is None
    assert restarted._pending_path().read_bytes() == (
        base_marker if action == "restore" else desired_marker)
    assert payload.read_bytes() == (base_payload if action == "restore" else desired_payload)
    assert script.read_bytes() == base_script
    if foreign_legacy:
        assert legacy.read_bytes() == legacy_before
    else:
        assert not legacy.exists(), "recovered legacy marker must not outlive its payload"
    assert "error" not in restarted.cancel_inject()
    assert not payload.exists() and not script.exists()
    assert not restarted._pending_path().exists()
    if foreign_legacy:
        assert legacy.read_bytes() == legacy_before


@pytest.mark.parametrize("closer", ["cancel_inject", "confirm_inject"])
@pytest.mark.parametrize("card", ["a", "b"])
def test_simultaneous_pending_injects_are_independent(closer, card):
    api = build_api(mock=True)
    a = Path(api.sd_root)
    write_launcher_change(api)
    marker_a = api._pending_path()
    b = second_card(api)
    api.set_sd_root(str(b))
    write_launcher_change(api)
    marker_b = api._pending_path()
    assert marker_a != marker_b
    active, other = (a, b) if card == "a" else (b, a)
    other_marker = marker_b if card == "a" else marker_a
    marker_bytes = other_marker.read_bytes()
    files = [other / "3DSort" / name for name in
             ("homemenu_save_new.bin", "homemenu_save_new.bin.sha")]
    files.append(other / "gm9" / "scripts" / "3DSort_inject.gm9")
    before = [p.read_bytes() for p in files]
    assert api.set_sd_root(str(active))["pendingInject"] is not None
    assert "error" not in getattr(api, closer)()
    assert other_marker.read_bytes() == marker_bytes
    assert [p.read_bytes() for p in files] == before
    assert api.set_sd_root(str(other))["pendingInject"] is not None


@pytest.mark.parametrize("legacy", [False, True])
def test_multi_region_card_only_respects_its_own_pending(legacy):
    api = build_api(mock=True)
    a = Path(api.sd_root)
    write_launcher_change(api)
    marker = api._pending_path()
    if legacy:
        marker.replace(api._legacy_pending_path())
    b = second_card(api)
    for sd, id1 in ((a, "1" * 32), (b, "2" * 32)):
        (sd / "Nintendo 3DS" / ("0" * 32) / id1 / "extdata" /
         "00000000" / "00000082").mkdir()
    api.set_sd_root(str(b))
    assert "error" not in api.set_region("JPN", force=True)
    api.set_sd_root(str(a))
    assert "inject" in api.set_region("USA", force=True)["error"].lower()


def test_failed_reimport_discards_previous_card_identity():
    api = build_api(mock=True)
    write_launcher_change(api)
    marker = api._pending_path()
    before = marker.read_bytes()
    ext = api.console.extdata_dir
    ext.rename(ext.with_name("removed"))
    with pytest.raises(FileNotFoundError, match="HOME menu extdata"):
        api.import_sd()
    assert api.console is None and api._candidates == []
    assert api._pending_inject_info() is None
    assert marker.read_bytes() == before
