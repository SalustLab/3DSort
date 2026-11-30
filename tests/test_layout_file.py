"""Layout files: export a layout on one console, rebuild it on another.

Two mocks stand in for two consoles. Slots differ between real consoles, so
every comparison here goes through title IDs and folder names, like the file.
"""
import json
import sys
from types import SimpleNamespace

import pytest

from app import build_api, pick_file_native
from core import layout, layout_file

SETTINGS = "n:0"   # System Settings, home pos 0
FOLDER = "f:0"     # "Homebrew" tile, home pos 9


def where(st):
    """{tid: (folder name or None, pos)} for every title, plus the Game Card."""
    names = st["folderNames"]
    out = {i["tid"]: (names.get(i["folder"]) if i["folder"] != -1 else None, i["pos"])
           for i in st["items"] + [s for s in st["system"] if s["tid"]]}
    cart = next((s for s in st["system"] if s["key"] == "cart"), None)
    if cart:
        out["cart"] = (None, cart["pos"])
    return out


def folders(st):
    return {name: st["folderPos"][fid] for fid, name in st["folderNames"].items()}


def export(api, tmp_path, name="layout.json"):
    path = tmp_path / name
    r = api.export_layout(str(path))
    assert "error" not in r, r.get("error")
    return path


def rearranged():
    """A console whose layout differs from the mock's default in every way the
    file carries: swapped titles, a title moved into a folder, a renamed folder."""
    api = build_api(mock=True)
    st = api.get_state()
    games = sorted((i for i in st["items"] if i["folder"] == -1), key=lambda i: i["pos"])
    api.swap_items(games[0]["key"], games[1]["key"])
    api.swap_items(SETTINGS, FOLDER)
    api.set_folder(games[2]["key"], 0, 4)
    api.folder_rename(0, "RPG")
    return api


def test_round_trip_on_the_same_console_changes_nothing(tmp_path):
    api = build_api(mock=True)
    before = api.get_state()
    st = api.import_layout(str(export(api, tmp_path)))
    assert st["staged"] == []
    assert where(st) == where(before)
    assert st["layoutImport"]["missing"] == st["layoutImport"]["moved"] == []


def test_layout_moves_to_another_console(tmp_path):
    source = rearranged()
    path = export(source, tmp_path)
    target = build_api(mock=True)
    st = target.import_layout(str(path))
    assert "error" not in st, st.get("error")
    rep = st["layoutImport"]
    assert rep["createdFolders"] == ["RPG"]
    assert rep["missing"] == [] and rep["moved"] == [] and rep["notInFile"] == []
    want = where(source.get_state())
    assert where(st) == want
    assert folders(st)["RPG"] == folders(source.get_state())["RPG"]
    # "Homebrew" is not in the file: it stays, on a free cell, now empty.
    assert "Homebrew" in folders(st)
    assert layout.issues(target.staging.state, target._unknown_holes) == []


def test_import_is_one_undoable_change(tmp_path):
    path = export(rearranged(), tmp_path)
    target = build_api(mock=True)
    before = where(target.get_state())
    st = target.import_layout(str(path))
    assert len(st["staged"]) == 1 and st["staged"][0].startswith("Imported layout from")
    assert where(target.undo()) == before


def test_imported_layout_writes(tmp_path):
    path = export(rearranged(), tmp_path)
    target = build_api(mock=True)
    want = where(target.import_layout(str(path)))
    st = target.write_sd()
    assert "error" not in st, st.get("error")
    assert st["pendingInject"] is not None     # folders and system apps moved
    assert st["staged"] == []
    assert where(st) == want


def test_titles_missing_on_either_side_are_reported_and_never_dropped(tmp_path):
    source = build_api(mock=True)
    path = export(source, tmp_path)
    data = json.loads(path.read_text(encoding="utf-8"))
    dropped = next(t for t in data["titles"] if t["folder"] is None and t["pos"] > 3)
    data["titles"].remove(dropped)
    data["titles"].append({"tid": "00040000deadbe00", "name": "Not Installed",
                           "folder": None, "pos": 200})
    path.write_text(json.dumps(data), encoding="utf-8")
    target = build_api(mock=True)
    count = len(target.get_state()["items"])
    st = target.import_layout(str(path))
    rep = st["layoutImport"]
    assert rep["missing"] == ["Not Installed"]
    assert rep["notInFile"] == [dropped["name"]]
    assert len(st["items"]) == count
    assert dropped["tid"] in where(st)


def test_two_titles_on_one_cell_keep_the_first_and_move_the_second(tmp_path):
    path = export(build_api(mock=True), tmp_path)
    data = json.loads(path.read_text(encoding="utf-8"))
    home = [t for t in data["titles"] if t["folder"] is None]
    home[1]["pos"] = home[0]["pos"]
    path.write_text(json.dumps(data), encoding="utf-8")
    target = build_api(mock=True)
    st = target.import_layout(str(path))
    assert st["layoutImport"]["moved"] == [home[1]["name"]]
    assert where(st)[home[0]["tid"]] == (None, home[0]["pos"])
    assert layout.issues(target.staging.state, target._unknown_holes) == []


def test_a_title_listed_twice_but_installed_once_is_not_reported_missing(tmp_path):
    path = export(build_api(mock=True), tmp_path)
    data = json.loads(path.read_text(encoding="utf-8"))
    title = next(t for t in data["titles"] if t["folder"] is None and t["pos"] > 3)
    data["titles"].append({**title, "pos": 200})
    path.write_text(json.dumps(data), encoding="utf-8")
    st = build_api(mock=True).import_layout(str(path))
    assert st["layoutImport"]["missing"] == []
    assert where(st)[title["tid"]] == (None, title["pos"])   # the first entry wins


def test_a_title_not_in_the_file_takes_the_first_free_cell(tmp_path):
    path = export(build_api(mock=True), tmp_path)
    data = json.loads(path.read_text(encoding="utf-8"))
    home = [t for t in data["titles"] if t["folder"] is None and t["pos"] > 3]
    data["titles"].remove(home[0])
    path.write_text(json.dumps(data), encoding="utf-8")
    taken = {t["pos"] for t in data["titles"] if t["folder"] is None}
    taken |= {f["pos"] for f in data["folders"]} | {data["gameCard"]["pos"]}
    st = build_api(mock=True).import_layout(str(path))
    first_free = next(p for p in range(layout.HOME_CAPACITY) if p not in taken)
    assert where(st)[home[0]["tid"]] == (None, first_free)
    assert first_free < max(taken)   # a gap, not the end of the grid


@pytest.mark.parametrize("typed, existing, want", [
    ("mine", [], "mine.json"),
    ("mine.JSON", [], "mine.JSON"),
    ("v1.2", [], "v1.2.json"),
    ("mine", ["mine.json"], "mine (2).json"),
    ("mine.json", ["mine.json"], "mine.json"),   # the dialog asked about this one
])
@pytest.mark.parametrize("as_list", [True, False])
def test_save_dialog_names_get_a_json_extension(tmp_path, monkeypatch, typed, existing, want, as_list):
    for name in existing:
        (tmp_path / name).write_text("x")
    picked = str(tmp_path / typed)
    window = SimpleNamespace(create_file_dialog=lambda *a, **k: [picked] if as_list else picked)
    monkeypatch.setitem(sys.modules, "webview", SimpleNamespace(
        windows=[window], SAVE_DIALOG=1, OPEN_DIALOG=2))
    assert pick_file_native(save=True, initial=str(tmp_path)) == str(tmp_path / want)
    assert pick_file_native(save=False, initial=str(tmp_path)) == picked


@pytest.mark.parametrize("change, message", [
    (lambda d: d.update(format="something-else"), "not a 3DSort layout"),
    (lambda d: d.update(version=99), "newer 3DSort"),
    (lambda d: d["titles"][0].update(folder=7), "not in the file"),
    (lambda d: d["titles"][0].update(pos=9999), "invalid position"),
    (lambda d: d["titles"][0].update(tid="zz"), "title ID"),
    (lambda d: d["folders"][0].update(name="x" * 17), "longer than 16 characters"),
    (lambda d: d["folders"][0].update(name=7), "no valid name"),
    (lambda d: d["folders"][0].pop("name"), "no valid name"),
])
def test_bad_files_are_refused_with_a_reason(tmp_path, change, message):
    api = build_api(mock=True)
    path = export(api, tmp_path)
    data = json.loads(path.read_text(encoding="utf-8"))
    change(data)
    path.write_text(json.dumps(data), encoding="utf-8")
    r = api.import_layout(str(path))
    assert message in r["error"]
    assert api.get_state()["staged"] == []


def test_a_file_that_is_not_json_is_refused(tmp_path):
    api = build_api(mock=True)
    path = tmp_path / "photo.json"
    path.write_bytes(b"\x89PNG not a layout")
    assert "Could not read" in api.import_layout(str(path))["error"]


def test_without_the_system_save_both_directions_ask_for_a_dump(tmp_path):
    api = build_api(mock=True, no_launcher=True)
    api.get_state()
    assert "3DSort_dump" in api.export_layout(str(tmp_path / "x.json"))["error"]
    assert "3DSort_dump" in api.import_layout(str(tmp_path / "x.json"))["error"]


def test_the_file_uses_title_ids_not_slots():
    api = build_api(mock=True)
    api.get_state()
    data = layout_file.build(api.staging.state, api._names)
    assert all(len(t["tid"]) == 16 for t in data["titles"])
    assert not any("slot" in t for t in data["titles"])
    assert layout_file.parse(json.loads(json.dumps(data)))["titles"]


def test_badges_on_the_target_keep_their_cell(tmp_path):
    path = export(build_api(mock=True), tmp_path)
    data = json.loads(path.read_text(encoding="utf-8"))
    title = next(t for t in data["titles"] if t["folder"] is None and t["pos"] > 3)
    title["pos"] = 30
    path.write_text(json.dumps(data), encoding="utf-8")
    target = build_api(mock=True, mock_badges=True)
    target.get_state()
    target.place_badge(0, -1, 30)
    st = target.import_layout(str(path))
    assert "error" not in st, st.get("error")
    assert st["layoutImport"]["moved"] == [title["name"]]
    assert st["layoutImport"]["badgesKept"] == 1
    assert where(st)[title["tid"]][1] != 30
    assert [(b["folder"], b["pos"]) for b in st["badges"]["placed"]] == [(-1, 30)]


def test_unnamed_folders_export_import_and_write(tmp_path):
    """The console lets a folder go unnamed (stored as all NULs)."""
    source = build_api(mock=True)
    source.get_state()
    defs = {**source.staging.state["folder_defs"]}
    defs[0] = {**defs[0], "name": ""}
    source._commit("Unnamed", folder_defs=defs)
    path = export(source, tmp_path)
    data = json.loads(path.read_text(encoding="utf-8"))
    assert "" in [f["name"] for f in data["folders"]]
    target = build_api(mock=True)
    st = target.import_layout(str(path))
    assert "error" not in st, st.get("error")
    assert st["layoutImport"]["createdFolders"] == ["Unnamed folder"]
    assert "" in st["folderNames"].values()
    st = target.write_sd()
    assert "error" not in st, st.get("error")
    assert "" in st["folderNames"].values()
