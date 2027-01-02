"""Read-only reconciliation of an AudioShelf project with the real gallery."""
import json
import re
import threading
import time
import unicodedata
from pathlib import Path

from PIL import Image
import artwork_store as store

PLAN = Path("/data/audioshelf-project.json")
CACHE = Path("/data/audioshelf-checks.json")
LOCK = threading.RLock()
WAKE = threading.Event()
REPORT = {"ready": False, "status": "Opening project"}
STAGE = {}
VERSION = 1


def clean(value, limit=200):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= limit:
        raise ValueError("Invalid project label")
    return value.strip()


def validate(raw):
    albums = []
    ids = set()
    if not isinstance(raw, list) or not 1 <= len(raw) <= 2500:
        raise ValueError("Expected a non-empty shelf")
    for a in raw:
        if not isinstance(a, dict):
            raise ValueError("Invalid album")
        uid = clean(a["id"], 80)
        if uid in ids:
            raise ValueError("Duplicate album identifier")
        ids.add(uid)
        tracks = a["tracks"]
        if not isinstance(tracks, list) or len(tracks) > 500:
            raise ValueError("Invalid track list")
        albums.append(dict(id=uid, artist=clean(a["artist"]), title=clean(a["title"]),
                           tracks=[clean(t, 450) for t in tracks],
                           provisional=a.get("provisional") is True))
    if sum(len(a["tracks"]) for a in albums) > 30000:
        raise ValueError("Shelf exceeds 30,000 tracks")
    return albums


def read(path, default):
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def persist(path, value):
    store._atomic_write(path, json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())


def install(body):
    """Stage short requests. Incomplete uploads never replace the active plan."""
    batch = clean(body["batch"], 80)
    total, offset = body["total"], body["offset"]
    rows = validate(body["albums"])
    if type(total) is not int or type(offset) is not int or not 0 <= offset < total <= 2500:
        raise ValueError("Invalid import bounds")
    with LOCK:
        current = read(PLAN, {})
        if current.get("batch") == batch:
            return {"saved": True, "count": len(current["albums"])}
        if body.get("previous") != current.get("batch"):
            raise ValueError("Project changed. Refresh before importing.")
        if offset == 0:
            STAGE.clear()
            STAGE.update(batch=batch, total=total, rows=[])
        if STAGE.get("batch") != batch or total != STAGE["total"] or offset > len(STAGE["rows"]):
            raise ValueError("Import interrupted. Start from the first batch.")
        pending = STAGE["rows"][:offset] + rows
        if len(pending) > total:
            raise ValueError("Too many albums")
        if len(pending) == total:
            data = dict(batch=batch, imported=int(time.time()), albums=validate(pending))
            persist(PLAN, data)
            STAGE.clear()
            WAKE.set()
            return {"saved": True, "count": total}
        STAGE["rows"] = pending
        return {"saved": False, "count": len(pending)}


# Recognise only presentation/edition qualifiers at the end of a title.
# Leave acoustic, live, demo, remix, reprise and numbered parts intact.
EDITION = re.compile(
    r"(?:\s*[(\[]\s*|\s+[-–—/]\s*|\s+(?=(?:19|20)\d\d\s|re-?master))"
    r"(?:(?:19|20)\d\d\s+)?(?:(?:digital(?:ly)?|stereo|mono)\s+)?"
    r"(?:re-?master(?:ed|z)?(?:\s+(?:edition|version|mix))?"
    r"|(?:stereo|mono)(?:\s+(?:mix|version))?|(?<=[0-9] )mix)"
    r"(?:\s*[-/ ]?\s*(?:19|20)\d\d)?\s*[)\]]?\s*$"
)
PUNCTUATION = str.maketrans({"’": "'", "‘": "'", "‐": "-", "‑": "-", "–": "-", "—": "-"})


def typography(s):
    return store._normalize(unicodedata.normalize("NFKC", s).translate(PUNCTUATION))


def base_title(title):
    title = typography(title)
    while True:
        short = EDITION.sub("", title).strip()
        if not short or short == title:
            return title
        title = short


def folded(s):
    s = re.sub(r"\bpts?\.?\s*(?=\d)", "part", s)
    s = re.sub(r"\bparts?\s*(?=\d)", "part", s)
    s = re.sub(r"\s+[&+]\s+", " and ", s)
    bare = "".join(c for c in unicodedata.normalize("NFKD", s) if c.isalnum() or c == "+")
    return bare or s


# Only apply documented alternate titles within the specified artist.
SUBTITLES = {("thebeatles", "norwegianwoodthisbirdhasflown"): "norwegianwood",
             ("pinkfloyd", "breatheintheair"): "breathe"}


def song_key(artist, title):
    who, what = folded(typography(artist)), folded(base_title(title))
    return who, SUBTITLES.get((who, what), what)


def music_index(items):
    exact, variants = {}, {}
    for row in items:
        for m in row.get("mappings", []):
            if m["kind"] != "song":
                continue
            value = m["value"]
            exact[store._normalize(value)] = row["id"]
            if " — " in value:
                artist, title = value.split(" — ", 1)
                pair = song_key(artist, title)
                if all(pair):
                    # Prefer an unqualified studio entry over a dated variant.
                    candidate = (base_title(title) != typography(title), base_title(title), row["id"])
                    variants.setdefault(pair, []).append(candidate)
    return exact, variants


def lookup(index, artist, title):
    exact, variants = index
    key = store._normalize(artist + " — " + title)
    if key in exact:
        return exact[key]
    candidates = variants.get(song_key(artist, title), ())
    if candidates:
        canonical = base_title(title)
        return min(candidates, key=lambda c: (c[1] != canonical, c[0]))[2]
    return None


_INDEX = (None, None)


def resolve(artist, title):
    global _INDEX
    with store.LOCK:
        stamp = signature(store.MANIFEST) if store._mounted() else None
        if not stamp or stamp != _INDEX[0]:
            data = store.gallery()
            _INDEX = (stamp if not data["read_only"] else None, music_index(data["items"]))
        index = _INDEX[1]
    return lookup(index, artist, title) or index[0].get(store._normalize(title))


def inspect_gif(path):
    """Require a real, decodable loop with motion. Report length separately."""
    with Image.open(path) as im:
        if im.format != "GIF" or im.size != (52, 32) or im.info.get("loop") != 0:
            return 0
        first, motion, ms = None, False, 0
        for i in range(721):
            try:
                im.seek(i)
            except EOFError:
                return ms if motion else 0
            im.load()
            if not motion:
                pixels = im.convert("RGB").tobytes()
                if first is None:
                    first = pixels
                motion = pixels != first
            ms += im.info.get("duration", 0)
    return 0


def signature(path):
    try:
        if not path.is_symlink() and path.is_file():
            st = path.stat()
            return [st.st_mtime_ns, st.st_size]
    except OSError:
        pass
    return []


def snapshot(plan, items, checks):
    index = music_index(items)
    animations = {r["id"] for r in items if r.get("animation") and store.ID_RE.fullmatch(r["id"])}
    albums, pending, paths = [], {}, {}
    needed = set()
    for a in plan["albums"]:
        row = {k: a[k] for k in ("id", "artist", "title", "provisional")}
        row.update(total=len(a["tracks"]), verified=0, installed=0, full=0, missing=[], failed=[], shorter=[])
        for title in a["tracks"]:
            uid = lookup(index, a["artist"], title)
            if not uid:
                key = song_key(a["artist"], title)
                if key not in needed:
                    row["missing"].append(title)
                    needed.add(key)
                else:
                    row.setdefault("shared", []).append(title)
                continue
            if uid not in animations:
                row["failed"].append(title)
                continue
            if uid not in paths:
                paths[uid] = signature(store.IMAGES / (uid + ".gif"))
            sig = paths[uid]
            if not sig:
                row["failed"].append(title)
                continue
            row["installed"] += 1
            entry = checks.get(uid)
            if not entry or entry[0] != sig:
                pending[uid] = sig
            elif not entry[1]:
                row["failed"].append(title)
            else:
                row["verified"] += 1
                if entry[1] == 24000:
                    row["full"] += 1
                else:
                    row["shorter"].append(title)
        row["complete"] = row["verified"] == row["total"] > 0
        albums.append(row)
    summary = {k: sum(r[k] for r in albums) for k in ("installed", "total", "verified", "full")}
    summary.update(needed=len(needed), ready=True, albums=len(albums), complete=sum(r["complete"] for r in albums),
                   full_albums=sum(r["full"] == r["total"] > 0 for r in albums),
                   missing=sum(len(r["missing"])+len(r.get("shared", [])) for r in albums),
                   failed=sum(len(r["failed"]) for r in albums), checking=len(pending),
                   batch=plan["batch"], imported=plan["imported"], checked=int(time.time()),
                   updated=int(store.MANIFEST.stat().st_mtime), capacity=store.MAX_ASSETS,
                   gallery=len(items), rows=albums)
    return summary, pending


def report(mode="summary"):
    with LOCK:
        result = REPORT.copy()
    if mode != "project":
        rows = result.pop("rows", [])
        if mode == "queue":
            result["rows"] = [r for r in rows if not r["complete"]]
        elif mode == "summary":
            result["next"] = next((r for r in rows if r["missing"]), None)
    return result


def publish(data):
    with LOCK:
        REPORT.clear()
        REPORT.update(data)


def audit(notify):
    """Only re-decode changed files. Resume after restart or a partial album."""
    checks, last, failures, alerted = None, None, 0, None
    def send(message):
        try:
            notify(message)
            return True
        except Exception as exc:
            print("AudioShelf alert delivery failed:", type(exc).__name__, flush=True)
            return False
    revisit = 0
    while True:
        delay = 4
        try:
            stamp = (signature(PLAN), signature(store.MANIFEST), store._mounted())
            force = WAKE.is_set()
            WAKE.clear()
            if not stamp[0]:
                publish({"ready": False, "status": "Import an AudioShelf collection to start tracking."})
            elif not stamp[2]:
                raise OSError("External artwork storage unavailable")
            elif force or stamp != last or time.monotonic() >= revisit:
                plan = read(PLAN, {})
                if checks is None:
                    try:
                        cache = read(CACHE, {})
                        checks = cache["checks"] if cache.get("version") == VERSION else {}
                    except (ValueError, KeyError, AttributeError):
                        checks = {}
                items = store.gallery()
                if items["read_only"]:
                    raise OSError("Gallery unavailable")
                snap, todo = snapshot(plan, items["items"], checks)
                publish(snap)
                last = stamp
                revisit = time.monotonic() + 180
                if todo:
                    # Bound each pass so edits are visible while a large shelf is checked.
                    start = time.monotonic()
                    for uid, sig in todo.items():
                        try:
                            path = store.IMAGES / (uid + ".gif")
                            if signature(path) != sig:
                                continue
                            checks[uid] = [sig, inspect_gif(path)]
                        except (OSError, ValueError, SyntaxError, EOFError, IndexError):
                            checks[uid] = [sig, 0]
                        if time.monotonic() - start >= 3:
                            break
                    persist(CACHE, {"version": VERSION, "checks": checks})
                    last, delay = None, .12
                if snap["failed"]:
                    if alerted != "file":
                        if send("Pixel Studio found a missing, static or unreadable animation. "
                               "Open AudioShelf progress in Pixel Studio to review the affected tracks."):
                            alerted = "file"
                elif alerted != "clear" and not todo:
                    if send(None):
                        alerted = "clear"
            failures = 0
        except Exception as exc:
            failures += 1
            last = None
            print("AudioShelf progress check failed:", type(exc).__name__, flush=True)
            problem = "Cannot verify progress. Check the storage drive and gallery, then retry in Pixel Studio."
            publish({"ready": False, "error": problem})
            if failures >= 3 and alerted != "error":
                if send(problem):
                    alerted = "error"
            delay = min(60, 4 * failures)
        WAKE.wait(delay)
