"""Layout files: a HOME menu layout that can move between consoles.

SaveData slots and Launcher slots are per console, so the file names every
title by its title ID, which is the same on every console. Folders are listed
by name and position; titles point at a folder by its index in that list.
Badges are not included: badge IDs depend on the collection installed on each
console, so badges already on the target grid stay where they are.

    {"format": "3dsort-layout", "version": 1,
     "folders": [{"name": "RPG", "pos": 9, "rows": 2}],
     "titles": [{"tid": "0004000000055d00", "name": "Pokemon Y",
                 "folder": 0, "pos": 0}],          # folder null = home grid
     "gameCard": {"pos": 3}}                       # or null

Positions are what the console stores: container-local cell numbers, column
major. A folder's cells depend on its rows, so rows travel with the folder.
"""
import copy

from core import layout

FORMAT = "3dsort-layout"
VERSION = 1
MAX_FOLDER_ROWS = 6
LAYOUT_KEYS = ("game_pos", "folders", "nand_pos", "nand_folder", "folder_defs", "cart_pos")


def _name_ok(name):
    # Empty is allowed: the console lets a folder go unnamed.
    return len(name.encode("utf-16-le")) <= 0x20


def build(st, names, region=None, exported=None) -> dict:
    """The file for staged state `st`. `names` maps title ID to display name."""
    fids = sorted(st["folder_defs"], key=lambda f: st["folder_defs"][f]["pos"])
    index = {fid: i for i, fid in enumerate(fids)}
    folders = [{"name": st["folder_defs"][f]["name"], "pos": st["folder_defs"][f]["pos"],
                "rows": st["folder_defs"][f]["rows"]} for f in fids]

    def entry(tid, folder, pos):
        return {"tid": f"{tid:016x}", "name": names.get(tid),
                "folder": None if folder == -1 else index[folder], "pos": pos}

    titles = [entry(st["tids"][s], st["folders"][s], st["game_pos"][s]) for s in st["tids"]]
    titles += [entry(st["nand_tids"][s], st["nand_folder"][s], st["nand_pos"][s])
               for s in st["nand_tids"]]
    titles.sort(key=lambda t: (-1 if t["folder"] is None else t["folder"], t["pos"]))
    badges = sum(1 for b in st.get("badge_layout", {}).values() if b.get("decoration") is None)
    out = {"format": FORMAT, "version": VERSION, "app": "3DSort"}
    if exported:
        out["exported"] = exported
    if region:
        out["region"] = region
    out.update(folders=folders, titles=titles,
               gameCard=None if st["cart_pos"] is None else {"pos": st["cart_pos"]},
               badgesNotIncluded=badges)
    return out


def parse(data) -> dict:
    """Checks a loaded file and returns it with title IDs as integers. Every
    problem is a ValueError whose message can be shown to the user as is."""
    if not isinstance(data, dict) or data.get("format") != FORMAT:
        raise ValueError("This is not a 3DSort layout file.")
    version = data.get("version")
    if type(version) is not int or version < 1:
        raise ValueError("This layout file has no valid version.")
    if version > VERSION:
        raise ValueError("This layout file was made by a newer 3DSort. Update 3DSort to import it.")
    folders, titles = data.get("folders", []), data.get("titles", [])
    if not isinstance(folders, list) or not isinstance(titles, list):
        raise ValueError("This layout file is damaged: folders and titles must be lists.")
    if len(folders) > 60:
        raise ValueError("This layout file has more than 60 folders.")
    out_folders = []
    for i, f in enumerate(folders):
        if not isinstance(f, dict) or not isinstance(f.get("name"), str):
            raise ValueError(f"Folder {i + 1} in the file has no valid name.")
        if not _name_ok(f["name"]):
            raise ValueError(f"Folder {i + 1} in the file has a name longer than 16 characters.")
        if type(f.get("pos")) is not int or not 0 <= f["pos"] < layout.HOME_CAPACITY:
            raise ValueError(f"Folder {f['name'] or i + 1} in the file has an invalid position.")
        rows = f.get("rows", 2)
        if type(rows) is not int or not 1 <= rows <= MAX_FOLDER_ROWS:
            raise ValueError(f"Folder {f['name'] or i + 1} in the file has an invalid row count.")
        out_folders.append({"name": f["name"], "pos": f["pos"], "rows": rows})
    out_titles = []
    for i, t in enumerate(titles):
        if not isinstance(t, dict):
            raise ValueError(f"Title {i + 1} in the file is damaged.")
        try:
            tid = int(t.get("tid"), 16)
        except (TypeError, ValueError):
            raise ValueError(f"Title {i + 1} in the file has no valid title ID.") from None
        folder = t.get("folder")
        if folder is not None and (type(folder) is not int or not 0 <= folder < len(out_folders)):
            raise ValueError(f"Title {t.get('name') or t['tid']} points at a folder that is not in the file.")
        container = -1 if folder is None else folder
        if type(t.get("pos")) is not int or not 0 <= t["pos"] < layout.capacity(container):
            raise ValueError(f"Title {t.get('name') or t['tid']} has an invalid position.")
        name = t.get("name") if isinstance(t.get("name"), str) else None
        out_titles.append({"tid": tid, "name": name, "folder": folder, "pos": t["pos"]})
    card = data.get("gameCard")
    if card is not None and (not isinstance(card, dict) or type(card.get("pos")) is not int
                             or not 0 <= card["pos"] < layout.HOME_CAPACITY):
        raise ValueError("The Game Card position in this layout file is invalid.")
    return {"folders": out_folders, "titles": out_titles,
            "gameCard": None if card is None else {"pos": card["pos"]}}


def plan(st, data, unknown, names) -> tuple[dict, dict]:
    """The staged-state changes that rebuild `data` on the console of `st`, and
    a report of what could not be reproduced exactly.

    Folders are matched by name (each target folder at most once) and created
    when missing. Titles are matched by title ID. Everything lands on its exact
    cell when that cell is free; badges and unknown cells on the target stay
    reserved, so a title whose cell is taken goes to the first free cell of the
    same container instead. Titles on this console that the file does not
    mention keep their container and take its first free cells once the file's
    titles are placed, so nothing is ever dropped. A title ID listed more often
    than it is installed uses its first entries; the extra ones are ignored."""
    data = parse(data)
    new = copy.deepcopy({k: st[k] for k in LAYOUT_KEYS})
    defs = new["folder_defs"]

    # ---- folders: match by name, create the rest -------------------------
    by_name = {}
    for fid in sorted(st["folder_defs"], key=lambda f: st["folder_defs"][f]["pos"]):
        by_name.setdefault(st["folder_defs"][fid]["name"], []).append(fid)
    referenced = set(st["folders"].values()) | set(st["nand_folder"].values())
    free_ids = [i for i in range(60) if i not in st["folder_defs"] and i not in referenced]
    fmap, created = {}, []
    for i, f in enumerate(data["folders"]):
        if by_name.get(f["name"]):
            fid = by_name[f["name"]].pop(0)
        else:
            if not free_ids:
                raise ValueError("No free folder slot left for the folders in this file (60 in use).")
            fid = free_ids.pop(0)
            defs[fid] = {"name": f["name"], "pos": None}
            created.append(f["name"] or "Unnamed folder")
        defs[fid]["rows"] = f["rows"]
        fmap[i] = fid

    # ---- occupancy: badges and unknown owners never move -----------------
    occupied = {(b["folder"], b["pos"]) for b in st.get("badge_layout", {}).values()
                if b.get("decoration") is None}
    for container, cells in dict(unknown).items():
        occupied |= {(container, p) for p in cells}

    def label(key):
        kind, n = key
        if kind == "g":
            return names.get(st["tids"][n]) or f"{st['tids'][n]:016x}"
        if kind == "n":
            return names.get(st["nand_tids"][n]) or f"{st['nand_tids'][n]:016x}"
        if kind == "f":
            return defs[n]["name"] or "Unnamed folder"
        return "Game Card"

    def set_pos(key, container, pos):
        kind, n = key
        if kind == "g":
            new["folders"][n], new["game_pos"][n] = container, pos
        elif kind == "n":
            new["nand_folder"][n], new["nand_pos"][n] = container, pos
        elif kind == "f":
            defs[n]["pos"] = pos
        else:
            new["cart_pos"] = pos
        occupied.add((container, pos))

    placed, later = set(), []   # later: (key, container, from_file)

    def put(key, container, pos):
        placed.add(key)
        if (container, pos) in occupied:
            later.append((key, container, True))
        else:
            set_pos(key, container, pos)

    for i, f in enumerate(data["folders"]):
        put(("f", fmap[i]), -1, f["pos"])
    by_tid = {}
    for slot, tid in st["tids"].items():
        by_tid.setdefault(tid, []).append(("g", slot))
    for slot, tid in st["nand_tids"].items():
        by_tid.setdefault(tid, []).append(("n", slot))
    missing = []
    for t in data["titles"]:
        if t["tid"] not in by_tid:
            missing.append(t["name"] or f"{t['tid']:016x}")
            continue
        if not by_tid[t["tid"]]:
            continue
        container = -1 if t["folder"] is None else fmap[t["folder"]]
        put(by_tid[t["tid"]].pop(0), container, t["pos"])
    if data["gameCard"] is not None and st["cart_pos"] is not None:
        put(("cart", None), -1, data["gameCard"]["pos"])

    # Not in the file: stay in their container, on the first cells the file left free.
    current = layout.entities(st)
    rest = sorted((k for k in current if k[0] in ("g", "n", "f", "cart") and k not in placed),
                  key=lambda k: current[k])
    later += [(k, current[k][0], False) for k in rest]
    moved, not_in_file = [], []
    for key, container, from_file in later:
        if container != -1 and container not in defs:
            container = -1
        free = next((p for p in range(layout.capacity(container))
                     if (container, p) not in occupied), None)
        if free is None and container != -1:
            container = -1
            free = next((p for p in range(layout.HOME_CAPACITY) if (-1, p) not in occupied), None)
        if free is None:
            raise ValueError("The home grid is full: this layout does not fit on this console.")
        set_pos(key, container, free)
        if from_file:
            moved.append(label(key))
        elif key[0] in ("g", "n"):
            not_in_file.append(label(key))

    report = {"titles": len(data["titles"]), "folders": len(data["folders"]),
              "createdFolders": created, "missing": missing, "moved": moved,
              "notInFile": not_in_file,
              "badgesKept": sum(1 for b in st.get("badge_layout", {}).values()
                                if b.get("decoration") is None)}
    return new, report
