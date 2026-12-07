import json
import os
import re
import shutil
import tempfile
import time
import zipfile
from pathlib import Path
from urllib.parse import urlparse, urljoin

import requests
from free_bandcamp_downloader.bandcamp_http_adapter import BandcampHTTPAdapter
from free_bandcamp_downloader.bc_free_downloader import BCFreeDownloader, BCFreeDownloaderOptions

BASE = Path("/media/storage")
ARTIST = "kinggizzard.bandcamp.com"
CATALOGUE = "https://" + ARTIST + "/music"
DEST = BASE / "music" / "King Gizzard & The Lizard Wizard"
MIN_FREE = 2 * 1024**3
MAX_ALBUM = 4 * 1024**3


def get(session, url, *, stage, **kwargs):
    if urlparse(url).scheme != "https":
        raise ValueError("Refusing non-HTTPS download")
    print(f"Request stage: {stage}; host: {urlparse(url).hostname}", flush=True)
    response = session.get(url, timeout=(15, 90), **kwargs)
    print(f"Response stage: {stage}; HTTP {response.status_code}; host: {urlparse(response.url).hostname}; content type: {response.headers.get('content-type', 'unknown')}", flush=True)
    if response.status_code in (401, 403, 429):
        print("Access restriction encountered; no retry or alternate route.", flush=True)
    response.raise_for_status()
    return response


def safe_extract(archive, target):
    with zipfile.ZipFile(archive) as z:
        if not z.infolist() or sum(x.file_size for x in z.infolist()) > MAX_ALBUM:
            raise ValueError("Unexpected archive size")
        for info in z.infolist():
            path = Path(info.filename)
            if path.is_absolute() or ".." in path.parts or "\\" in info.filename:
                raise ValueError("Unsafe archive path")
            if (info.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError("Archive contains a symlink")
        if z.testzip() is not None:
            raise ValueError("Corrupt ZIP")
        z.extractall(target)
    if not any(p.is_file() and p.suffix.lower() == ".flac" for p in target.rglob("*")):
        raise ValueError("No FLAC files in archive")


def archive_one(session, free_url, folder, album_id, source):
    with tempfile.TemporaryDirectory(prefix=".partial-", dir=DEST) as tmp:
        temp = Path(tmp)
        from bs4 import BeautifulSoup
        page = get(session, urljoin(source, free_url), stage="official free download page")
        soup = BeautifulSoup(page.text, "html.parser")
        items = json.loads(soup.find("div", id="pagedata")["data-blob"])["digital_items"]
        item = next(x for x in items if int(x["item_id"]) == album_id and x["type"] == "album")
        url = item["downloads"]["flac"]["url"]
        archive = temp / "album.zip"
        with get(session, url, stage="official audio archive", stream=True) as response:
            size = int(response.headers.get("content-length", "0"))
            if size > MAX_ALBUM:
                raise ValueError("Album exceeds size limit")
            written = 0
            with archive.open("wb") as out:
                for chunk in response.iter_content(1024 * 1024):
                    written += len(chunk)
                    if written > MAX_ALBUM or shutil.disk_usage(BASE).free < MIN_FREE:
                        raise ValueError("Download size or free-space limit reached")
                    out.write(chunk)
            if size and written != size:
                raise ValueError("Incomplete download")
        target = temp / "extracted"
        target.mkdir()
        safe_extract(archive, target)
        (target / ".bandcamp-source.json").write_text(json.dumps({"id": album_id, "url": source}))
        if folder.exists():
            raise FileExistsError("Refusing to overwrite existing album")
        target.rename(folder)


def main():
    if not BASE.is_dir() or BASE.is_symlink():
        raise RuntimeError("Expected storage directory is unavailable")
    if shutil.disk_usage(BASE).free < MIN_FREE:
        raise RuntimeError("Less than 2 GiB free on storage")
    DEST.mkdir(parents=True, exist_ok=True)
    session = requests.Session()
    session.mount("https://", BandcampHTTPAdapter(max_retries=0))
    from bs4 import BeautifulSoup
    # One known public album, no catalogue scraping or bulk retries.
    urls = ["https://kinggizzard.bandcamp.com/album/12-bar-bruise"]
    print("Single-album diagnostic; no automatic bulk downloads.", flush=True)
    print(f"Found {len(urls)} official album URLs. Destination: {DEST}", flush=True)
    summary = {"downloaded": [], "already_present": [], "requires_manual_download": [], "failed": []}
    for index, source in enumerate(urls, 1):
        try:
            print(f"[{index}/{len(urls)}] {source}", flush=True)
            page = BeautifulSoup(get(session, source, stage="public album page").text, "html.parser")
            info = BCFreeDownloader.get_album_info(page)["tralbum_data"]
            current = info["current"]
            album_id = int(current["id"])
            title = re.sub(r'[^\w .!()&,-]+', "_", current["title"]).strip(" .")[:100]
            folder = DEST / f"{title} [{album_id}]"
            if (folder / ".bandcamp-source.json").is_file() and any(folder.rglob("*.flac")):
                summary["already_present"].append(source)
                continue
            free_url = info.get("freeDownloadPage")
            if not free_url or not info.get("hasAudio"):
                summary["requires_manual_download"].append(source)
                print("No direct free album download; normal checkout or email may be required; skipping.", flush=True)
                continue
            archive_one(session, free_url, folder, album_id, source)
            summary["downloaded"].append(source)
            print("Saved:", folder, flush=True)
        except requests.HTTPError as exc:
            status = exc.response.status_code if exc.response is not None else 0
            summary["failed"].append({"url": source, "error": f"HTTP {status}"})
            print(f"HTTP {status}", flush=True)
            if status in (401, 403, 429):
                print("Access limited; stopping rather than retrying.", flush=True)
                break
        except Exception as exc:
            summary["failed"].append({"url": source, "error": type(exc).__name__})
            print(f"Failed: {type(exc).__name__}: {exc}", flush=True)
        finally:
            time.sleep(3)
    summary["catalogue_count"] = len(urls)
    summary["not_processed"] = len(urls) - sum(len(summary[k]) for k in ("downloaded", "already_present", "requires_manual_download", "failed"))
    report = DEST / ".diagnostic-report.json"
    temp_report = DEST / ".diagnostic-report.tmp"
    temp_report.write_text(json.dumps(summary, indent=2))
    os.replace(temp_report, report)
    print(json.dumps({k: len(v) if isinstance(v, list) else v for k, v in summary.items()}), flush=True)
    if summary["failed"] or summary["requires_manual_download"] or summary["not_processed"]:
        print("Incomplete: see .diagnostic-report.json", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
