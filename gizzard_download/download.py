"""Import user-downloaded official Bandcamp FLAC ZIPs, entirely offline."""
import hashlib
import json
import os
import re
import shutil
import tempfile
import time
import zipfile
from pathlib import Path

from mutagen.flac import FLAC

BASE = Path("/media/storage")
DEST = BASE / "music" / "King Gizzard & The Lizard Wizard"
INBOX = BASE / "music" / "bandcamp-inbox"
MIN_FREE = 2 * 1024**3
MAX_ALBUM = 4 * 1024**3
ARTIST = "kinggizzardandthelizardwizard"


def normalized(value):
    return re.sub(r"[^a-z0-9]", "", value.casefold())


def artist_matches(value, album=""):
    credit = normalized(value).replace("and", "")
    primary = ARTIST.replace("and", "")
    if credit == primary:
        return True
    # Explicitly allow the official collaboration only for this album.
    if normalized(album) == "sketchesofbrunswickeast":
        return credit in {primary + "mildhighclub", "mildhighclub" + primary, primary + "withmildhighclub", primary + "xmildhighclub"}
    return False


def safe_name(value):
    return re.sub(r'[^\w .!()&,-]+', "_", value).strip(" .")[:120] or "Untitled"


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def extract_verified(archive, target):
    with zipfile.ZipFile(archive) as z:
        entries = z.infolist()
        total = sum(x.file_size for x in entries)
        if not entries or total > MAX_ALBUM or total + MIN_FREE > shutil.disk_usage(BASE).free:
            raise ValueError("Archive too large or insufficient free space")
        seen = set()
        for info in entries:
            path = Path(info.filename)
            if path.is_absolute() or ".." in path.parts or "\\" in info.filename or not path.parts:
                raise ValueError("Unsafe archive path")
            if (info.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError("Archive contains symlink")
            if path in seen:
                raise ValueError("Duplicate archive path")
            seen.add(path)
        if z.testzip() is not None:
            raise ValueError("Archive CRC failed")
        z.extractall(target)


def import_one(archive):
    if archive.is_symlink() or not archive.is_file() or archive.stat().st_size > MAX_ALBUM:
        raise ValueError("Unsafe or oversized input")
    sha = digest(archive)
    for marker in DEST.glob("*/.bandcamp-import.json"):
        try:
            record = json.loads(marker.read_text())
            if record.get("sha256") == sha and any(marker.parent.rglob("*.flac")):
                return "already_present", str(marker.parent)
        except (OSError, ValueError):
            continue
    with tempfile.TemporaryDirectory(prefix=".import-", dir=DEST) as temp:
        target = Path(temp) / "album"
        target.mkdir()
        extract_verified(archive, target)
        tracks = [p for p in target.rglob("*") if p.is_file() and p.suffix.lower() == ".flac"]
        if not tracks:
            raise ValueError("No FLAC audio found; select FLAC on Bandcamp")
        albums = set()
        for track in tracks:
            tags = FLAC(track)
            artist = tags.get("albumartist", []) or tags.get("artist", [])
            album = tags.get("album", [])
            if not album or not any(artist_matches(a, album[0]) for a in artist + tags.get("artist", [])):
                print(f"Rejected tags: album={album!r}, artist={artist!r}", flush=True)
                raise ValueError("Missing album tags or unexpected artist")
            albums.add(album[0])
        if len(albums) != 1:
            raise ValueError("Archive contains multiple albums")
        title = albums.pop()
        # Use case-insensitive comparison of tags with earlier direct downloads too.
        for existing in DEST.iterdir():
            if not existing.is_dir() or existing.name.startswith("."):
                continue
            audio = next(existing.rglob("*.flac"), None)
            if audio:
                try:
                    prior = FLAC(audio).get("album", [])
                    if prior and normalized(prior[0]) == normalized(title):
                        return "already_present", str(existing)
                except Exception:
                    pass
        folder = DEST / safe_name(title)
        if folder.exists():
            raise FileExistsError("Existing album folder; refusing to overwrite")
        (target / ".bandcamp-import.json").write_text(json.dumps({
            "sha256": sha, "archive": archive.name, "album": title, "tracks": len(tracks)
        }, indent=2))
        target.rename(folder)
        return "imported", str(folder)


def main():
    if not BASE.is_dir() or BASE.is_symlink():
        raise RuntimeError("Expected external storage directory unavailable")
    DEST.mkdir(parents=True, exist_ok=True)
    INBOX.mkdir(parents=True, exist_ok=True)
    print(f"Offline importer ready. Put official Bandcamp FLAC ZIPs in {INBOX}.", flush=True)
    print(f"Output: {DEST}; source archives are retained.", flush=True)
    report = {"imported": [], "already_present": [], "failed": []}
    # A single manually launched import pass. Ignore browser partial files.
    for archive in sorted(INBOX.glob("*.zip")):
        try:
            first = archive.stat()
            time.sleep(2)
            second = archive.stat()
            if (first.st_size, first.st_mtime_ns) != (second.st_size, second.st_mtime_ns):
                raise ValueError("Archive still being copied")
            status, folder = import_one(archive)
            report[status].append({"archive": archive.name, "folder": folder})
            print(f"{status}: {archive.name} -> {folder}", flush=True)
        except Exception as exc:
            report["failed"].append({"archive": archive.name, "error": str(exc)})
            print(f"Failed: {archive.name}: {exc}", flush=True)
    tmp = DEST / ".import-report.tmp"
    tmp.write_text(json.dumps(report, indent=2))
    os.replace(tmp, DEST / ".import-report.json")
    print(json.dumps({k: len(v) for k, v in report.items()}), flush=True)
    return 1 if report["failed"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
