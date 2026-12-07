"""One ordinary browser checkout for an artist-authorized free album."""
import re
import json
import os
import time
import threading
from datetime import datetime, timezone
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright, TimeoutError as PWTimeout
from download import BASE, DEST, INBOX, MIN_FREE, import_one, normalized

URL = "https://kinggizzard.bandcamp.com/album/12-bar-bruise"


# MemAvailable is the kernel's estimate of reclaimable host RAM, not merely
# MemFree. Fail closed if host memory information cannot be read.
MIB = 1024 * 1024
START_MIN_MIB = 1024
STOP_MIN_MIB = 384
MEMORY_WAIT_SECONDS = 600

class MemoryPressure(RuntimeError):
    pass

def memory_available_mib():
    for line in Path("/proc/meminfo").read_text().splitlines():
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) // 1024
    raise MemoryPressure("Cannot determine host available RAM")

def wait_for_memory(progress, minimum=START_MIN_MIB):
    deadline = time.monotonic() + MEMORY_WAIT_SECONDS
    while True:
        available = memory_available_mib()
        progress(f"RAM available: {available} MiB; need {minimum} MiB")
        if available >= minimum:
            return
        if time.monotonic() >= deadline:
            raise MemoryPressure("Host memory remained below safe threshold; stopped without retry")
        time.sleep(15)

def check_memory():
    available = memory_available_mib()
    if available < STOP_MIN_MIB:
        raise MemoryPressure(f"Host memory critical: {available} MiB; releasing Chromium")

def transfer_monitor(work, stop, abort):
    # Separate thread samples disk only. Playwright operations stay in the
    # original thread. If critically low RAM or a stalled transfer persists,
    # signal the main process, which cancels the browser download.
    last_bytes = 0
    last_growth = time.monotonic()
    last_sample = last_growth
    while not stop.wait(5):
        try:
            current = sum(f.stat().st_size for f in Path(work).iterdir()
                          if f.is_file() and f.name != "completed.zip")
            now = time.monotonic()
            speed = max(0, current - last_bytes) / MIB / max(0.1, now-last_sample)
            available = memory_available_mib()
            print(f"TRANSFER: {current/MIB:.1f} MiB on disk | {speed:.1f} MiB/s | RAM available {available} MiB", flush=True)
            if current > last_bytes:
                last_growth = now
            if available < STOP_MIN_MIB:
                abort.append(f"Host memory critical: {available} MiB")
                return
            if now - last_growth >= 180:
                abort.append("No download file growth for 180 seconds")
                return
            if now - last_growth >= 60:
                print("WARNING: no download file growth for at least 60 seconds", flush=True)
            last_bytes, last_sample = current, now
        except OSError:
            continue

def visible_one(locator):
    items = [x for x in locator.all() if x.is_visible()]
    if len(items) != 1:
        raise RuntimeError(f"Expected one visible control, found {len(items)}")
    return items[0]

def button_or_link(page, pattern):
    return visible_one(page.get_by_role("button", name=pattern).or_(page.get_by_role("link", name=pattern)))

def dismiss_overlays(page):
    # Use the site's visible controls, never remove overlays or force a click.
    footer = page.locator("page-footer")
    for pattern in (
        r"^(accept necessary only|reject all(?: cookies)?|reject|decline(?: all)?|only (?:use )?(?:essential|necessary)(?: cookies)?|necessary cookies only|do not accept|no thanks|no,? thank you)$",
        r"^(dismiss|close|not now|maybe later|continue without accepting)$",
    ):
        for scope in (footer,):
            controls = scope.get_by_role("button", name=re.compile(pattern, re.I)).or_(
                scope.get_by_role("link", name=re.compile(pattern, re.I)))
            candidates = [c for c in controls.all() if c.is_visible() and c.is_enabled()]
            if len(candidates) == 1:
                print("Dismissing overlay via visible control:", candidates[0].inner_text()[:120], flush=True)
                candidates[0].click(timeout=15000)
                page.wait_for_timeout(350)
                break
    # Footer-specific diagnostics if still blocked; no cookies, tokens or raw HTML in logs.
    if footer.count():
        print("Footer controls:", [
            (b.inner_text() or b.get_attribute("aria-label") or "")[:100]
            for b in footer.get_by_role("button").all() if b.is_visible()
        ][:20], flush=True)

def stage(name):
    print("Browser stage:", name, flush=True)

def download_album(url, progress):
    if not BASE.is_dir() or BASE.is_symlink() or shutil.disk_usage(BASE).free < MIN_FREE:
        raise RuntimeError("External media storage unavailable or too full")
    DEST.mkdir(parents=True, exist_ok=True)
    INBOX.mkdir(parents=True, exist_ok=True)
    def stage(name):
        progress(name)
        print("Browser stage:", name, flush=True)
    wait_for_memory(progress)
    with tempfile.TemporaryDirectory(prefix=".browser-", dir=INBOX) as work, sync_playwright() as p:
        browser = p.chromium.launch(headless=True, downloads_path=work)
        context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 1000})
        context.set_default_timeout(20000)
        page = context.new_page()
        blocked = []
        def observe(response):
            host = urlparse(response.url).hostname or ""
            if response.status in (401, 403, 429) and (host == "bandcamp.com" or host.endswith(".bandcamp.com")):
                if response.request.resource_type == "document" or "download" in urlparse(response.url).path:
                    blocked.append((response.status, host))
                    print(f"Access restriction: HTTP {response.status} at {host}", flush=True)
        context.on("response", observe)
        def check():
            check_memory()
            if blocked:
                raise RuntimeError("Bandcamp access restriction; stopping without retries")
        def download_page():
            for candidate in reversed(context.pages):
                if candidate.is_closed():
                    continue
                if candidate.get_by_text(re.compile(r"download now", re.I)).count():
                    return candidate
            return None
        closed = False
        try:
            stage("album page")
            response = page.goto(url, wait_until="domcontentloaded")
            check()
            if not response or response.status != 200:
                raise RuntimeError("Album page did not load successfully")
            stage("dismiss normal site overlays")
            page.wait_for_timeout(1000)
            dismiss_overlays(page)
            check()
            stage("open normal digital album checkout")
            buy = button_or_link(page, re.compile(r"^buy digital album$", re.I))
            try:
                buy.click(timeout=5000)
            except PWTimeout:
                check()
                if not any(d.is_visible() for d in page.get_by_role("dialog").all()):
                    dismiss_overlays(page)
                    check()
                    buy.click(timeout=10000)
            stage("set name-your-price to zero")
            price = page.locator("input[name='price'], input[name='amount'], input#userPrice, input#price, input[id*='price' i], input[class*='price' i]")
            price = visible_one(price)
            price.fill("0")
            price.press("Tab")
            print("Checkout price after entry:", price.input_value(), flush=True)
            check()
            # Never select a payment method or click a purchase button.
            stage("select free computer download")
            # The price dialog can update asynchronously after blur.
            # Allow only clearly labelled download controls, never purchase/payment.
            free = None
            pattern = re.compile(r"^(?:download(?: now| to your computer)?|free download|download for free|get (?:the )?album for free)(?:[.!])?$", re.I)
            for _ in range(20):
                check()
                candidates = page.get_by_role("button", name=pattern).or_(page.get_by_role("link", name=pattern)).or_(page.locator("input[type=submit][value], input[type=button][value]").filter(visible=True))
                matches = [c for c in candidates.all() if c.is_visible() and c.is_enabled() and pattern.fullmatch((c.get_attribute("value") or c.inner_text() or c.get_attribute("aria-label") or "").strip())]
                if len(matches) == 1:
                    free = matches[0]
                    break
                page.wait_for_timeout(500)
            if free is None:
                # The live checkout renders the explicit zero-price action as
                # visible text rather than an accessible button or link.
                phrase = re.compile(r"^(?:Alternatively,\\s*)?continue with zero and download to your computer\\.?$", re.I)
                dialog = page.get_by_role("dialog")
                # Live DOM confirms this is an A element without accessible link role.
                # Click only the visible anchor in the explicit zero-price sentence.
                candidates = dialog.locator("a").filter(has_text=re.compile(r"^download to your computer$", re.I))
                matches = [c for c in candidates.all() if c.is_visible() and c.is_enabled()]
                if len(matches) == 1:
                    print("Located exact zero-price download anchor.", flush=True)
                else:
                    candidates = dialog.get_by_text(phrase)
                    matches = [c for c in candidates.all() if c.is_visible() and c.is_enabled()]
                if len(matches) != 1:
                    # The sentence may contain an independently clickable child.
                    # Restrict the fallback to the explicit zero-price wording.
                    candidates = dialog.get_by_text(re.compile(r"^continue with zero$", re.I))
                    matches = [c for c in candidates.all() if c.is_visible() and c.is_enabled()]
                if len(matches) != 1:
                    # Record only DOM structure and public wording, not raw HTML or tokens.
                    for d in dialog.all():
                        if d.is_visible():
                            print("Zero-price text structure:", d.evaluate("""el => Array.from(el.querySelectorAll('*')).filter(n => n.getClientRects().length && /continue with zero|download to your computer/i.test(n.innerText || '') && (n.innerText || '').length < 180).map(n => ({tag:n.tagName,role:n.getAttribute('role'),text:n.innerText, cursor:getComputedStyle(n).cursor})).slice(-20)"""), flush=True)
                if len(matches) == 1:
                    free = matches[0]
                    print("Located explicit zero-price checkout text.", flush=True)
            if free is None:
                for dialog in page.get_by_role("dialog").all():
                    if dialog.is_visible():
                        print("Checkout dialog text:", dialog.inner_text()[:1800], flush=True)
                        print("Checkout form controls:", [{"tag": c.evaluate("(el) => el.tagName"), "type": c.get_attribute("type"), "name": c.get_attribute("name"), "placeholder": c.get_attribute("placeholder"), "label": c.get_attribute("aria-label"), "value": c.get_attribute("value") if c.get_attribute("type") in ("button", "submit") else None, "enabled": c.is_enabled()} for c in dialog.locator("input, button, select, textarea").all() if c.is_visible()][:40], flush=True)
                for scope in [page.get_by_role("dialog"), page]:
                    for role in ("button", "link"):
                        controls = [(c.inner_text() or c.get_attribute("aria-label") or "").strip()[:100]
                                    for c in scope.get_by_role(role).all() if c.is_visible()]
                        print("Visible checkout", role, "labels:", [x for x in controls if x][:60], flush=True)
                if any(c.is_visible() for c in page.locator("input[type=email]").all()):
                    raise RuntimeError("Email confirmation required; no address submitted")
                raise RuntimeError("No unique explicit free-download control found")
            if price.input_value().strip() not in ("0", "0.00", "0.0"):
                raise RuntimeError("Checkout price no longer zero; stopping")
            print("Selected free checkout control:", (free.get_attribute("value") or free.inner_text())[:120], flush=True)
            free.click()
            # The ordinary checkout can open another tab or update the current page.
            target = None
            for _ in range(20):
                check()
                target = download_page()
                if target:
                    break
                page.wait_for_timeout(500)
            if target is None:
                if any(x.is_visible() for x in page.locator("input[type=email]").all()):
                    raise RuntimeError("Email confirmation required; no address submitted")
                raise RuntimeError("No ordinary download page appeared")
            host = urlparse(target.url).hostname or ""
            if not (host == "bandcamp.com" or host.endswith(".bandcamp.com")):
                raise RuntimeError("Unexpected download page host")
            dismiss_overlays(target)
            check()
            # A second zero-price confirmation is displayed on the original
            # album page before the separate download/format page.
            received = []
            def watch_downloads(p):
                p.on("download", lambda d: received.append(d))
            for p in context.pages:
                watch_downloads(p)
            context.on("page", watch_downloads)
            if urlparse(target.url).path.startswith("/album/"):
                stage("confirm free computer download")
                confirm = target.locator("button").filter(has_text=re.compile(r"^Download Now$", re.I))
                confirm = visible_one(confirm)
                confirm.click(timeout=15000)
                for _ in range(30):
                    check()
                    if received:
                        break
                    pages = [p for p in context.pages if not p.is_closed() and urlparse(p.url).hostname
                             and (urlparse(p.url).hostname == "bandcamp.com" or urlparse(p.url).hostname.endswith(".bandcamp.com"))
                             and not urlparse(p.url).path.startswith("/album/") and p.url != "about:blank"]
                    if pages:
                        target = pages[-1]
                        break
                    target.wait_for_timeout(500)
                if not received and urlparse(target.url).path.startswith("/album/"):
                    print("Confirmation dialog text:", [d.inner_text()[:1000] for d in target.get_by_role("dialog").all() if d.is_visible()], flush=True)
                    raise RuntimeError("Free confirmation did not open a separate download page or start a download")
            if received:
                stage("official browser download already started")
                download = received[0]
            else:
                stage("choose FLAC")
                # The download page may use a custom menu rather than a native select.
                # Work only through visible UI elements and do not alter download URLs.
                format_selected = False
                for _ in range(12):
                    check()
                    selects = [x for x in target.locator("select").all() if x.is_visible() and any(
                        re.match(r"^FLAC\b", option.inner_text().strip(), re.I) for option in x.locator("option").all())]
                    if len(selects) == 1:
                        option = next(x for x in selects[0].locator("option").all() if re.match(r"^FLAC\b", x.inner_text().strip(), re.I))
                        selects[0].select_option(value=option.get_attribute("value"))
                        format_selected = True
                        break
                    flac_options = [x for x in target.get_by_text(re.compile(r"^FLAC(?:\s*\([^)]*\))?$", re.I)).all()
                                    if x.is_visible() and x.is_enabled()]
                    if len(flac_options) == 1:
                        flac_options[0].click()
                        format_selected = True
                        break
                    menu = target.get_by_role("button", name=re.compile(r"^(?:MP3(?:\s+V0|\s+320)?|format|audio format)(?:\s*[:▼▾])?$", re.I)).or_(
                        target.get_by_text(re.compile(r"^MP3(?:\s+V0|\s+320)?(?:\s*[:▼▾])?$", re.I)))
                    menus = [x for x in menu.all() if x.is_visible() and x.is_enabled()]
                    if len(menus) == 1:
                        menus[0].click(timeout=10000)
                        target.wait_for_timeout(350)
                        opts = [x for x in target.get_by_text(re.compile(r"^FLAC(?:\s*\([^)]*\))?$", re.I)).all() if x.is_visible() and x.is_enabled()]
                        if len(opts) == 1:
                            opts[0].click(timeout=10000)
                            format_selected = True
                            break
                        break
                    target.wait_for_timeout(500)
                if not format_selected:
                    print("Download page visible text:", target.locator("body").inner_text()[:2000], flush=True)
                    print("Format control structure:", target.locator("body").evaluate("""el => Array.from(el.querySelectorAll('select, option, button, a, [role], div, span')).filter(n => n.getClientRects().length && /MP3|FLAC|format|download now/i.test(n.innerText || '') && (n.innerText || '').length < 160).map(n => ({tag:n.tagName,role:n.getAttribute('role'),text:n.innerText,cursor:getComputedStyle(n).cursor})).slice(-50)"""), flush=True)
                    raise RuntimeError("Could not select FLAC through the normal visible format picker")
                print("Selected FLAC through visible controls.", flush=True)
                check()
                stage("click official download button")
                # Official format selection may initiate a download itself, or
                # render an ordinary link labelled Download rather than Download Now.
                control = None
                label = re.compile(r"^download(?: now| album| flac)?(?:\\s*\\([^)]*\\))?$", re.I)
                # Allow server-side archive preparation to finish. Do not
                # reload, reissue checkout, or retry an access-denied request.
                for attempt in range(300):
                    check()
                    if received:
                        break
                    if attempt % 30 == 0:
                        preparing = any(c.is_visible() for c in target.get_by_text(re.compile(r"^Preparing(?:[.]+)?$", re.I)).all())
                        print("Archive preparation:", "Preparing" if preparing else "checking visible download control", flush=True)
                    candidates = target.get_by_role("button", name=label).or_(
                        target.get_by_role("link", name=label)).or_(
                        target.locator("a, button").filter(has_text=label))
                    matches = [c for c in candidates.all() if c.is_visible() and c.is_enabled()]
                    if len(matches) == 1:
                        control = matches[0]
                        break
                    target.wait_for_timeout(500)
                if received:
                    download = received[0]
                elif control is not None:
                    print("Official download control:", control.inner_text()[:120], flush=True)
                    with target.expect_download(timeout=120000) as event:
                        control.click()
                    download = event.value
                else:
                    print("Final download page text:", target.locator("body").inner_text()[:2000], flush=True)
                    print("Final download control structure:", target.locator("body").evaluate("""el => Array.from(el.querySelectorAll('a, button, input, [role], span, div')).filter(n => n.getClientRects().length && /download|FLAC/i.test(n.innerText || n.value || '') && (n.innerText || n.value || '').length < 180).map(n => ({tag:n.tagName,role:n.getAttribute('role'),text:n.innerText || (['submit','button'].includes(n.type) ? n.value : ''),cursor:getComputedStyle(n).cursor})).slice(-40)"""), flush=True)
                    raise RuntimeError("No unique visible official download control found")
            stage("transfer archive")
            # Chromium writes the archive to downloads_path as it transfers.
            # CDP download events allow the sync Playwright thread to stay
            # responsive and cancel safely instead of blocking in failure().
            stop_monitor = threading.Event()
            abort = []
            monitor = threading.Thread(target=transfer_monitor, args=(work, stop_monitor, abort), daemon=True)
            monitor.start()
            try:
                # A worker cannot call sync Playwright. Pump browser events
                # and observe the completed on-disk ZIP without copying it.
                deadline = time.monotonic() + 1800
                completed = None
                while time.monotonic() < deadline:
                    check()
                    if abort:
                        raise RuntimeError(abort[0])
                    for candidate in Path(work).iterdir():
                        if candidate.is_file() and not candidate.name.endswith((".crdownload", ".tmp")) and zipfile.is_zipfile(candidate):
                            completed = candidate
                            break
                    if completed is not None:
                        break
                    target.wait_for_timeout(1000)
                if completed is None:
                    raise RuntimeError("Archive transfer deadline exceeded")
                name = Path(download.suggested_filename).name
                if not name.lower().endswith(".zip"):
                    raise RuntimeError("Expected album ZIP; received unexpected file type")
                archive = INBOX / name
                if archive.exists():
                    raise FileExistsError("Archive already exists; refusing overwrite")
                # Retain a verified candidate before the browser removes its
                # temporary download directory. Rename avoids another copy.
                completed.rename(archive)
                print(f"TRANSFER COMPLETE: {archive.stat().st_size/MIB:.1f} MiB", flush=True)
            finally:
                stop_monitor.set()
                monitor.join(timeout=6)
            stage("release Chromium memory")
            context.close()
            browser.close()
            closed = True
            wait_for_memory(progress, minimum=512)
            stage("validate and import official album ZIP")
            with zipfile.ZipFile(archive) as z:
                if not any(n.lower().endswith(".flac") for n in z.namelist()):
                    print(f"Official archive saved to {archive}; no FLAC found, retained without importing.", flush=True)
                    raise RuntimeError("Downloaded archive does not contain FLAC")
            status, folder = import_one(archive)
            print(f"Browser download succeeded: {status} -> {folder}; {archive.stat().st_size:,} bytes", flush=True)
            return {"status": status, "folder": folder, "bytes": archive.stat().st_size}
        except Exception as exc:
            print(f"Browser test stopped: {type(exc).__name__}: {str(exc).splitlines()[0]}", flush=True)
            raise
        finally:
            if not closed:
                context.close()
                browser.close()


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def atomic_json(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    os.replace(tmp, path)


def main():
    if not BASE.is_dir() or BASE.is_symlink() or shutil.disk_usage(BASE).free < MIN_FREE:
        raise RuntimeError("External media storage unavailable or too full")
    DEST.mkdir(parents=True, exist_ok=True)
    INBOX.mkdir(parents=True, exist_ok=True)
    report_path = DEST / ".catalogue-progress.json"
    options_path = Path("/data/options.json")
    options = json.loads(options_path.read_text()) if options_path.is_file() else {}
    if options.get("mode", "offline_import") != "authorized_batch":
        print("Offline import mode: no Bandcamp requests will be made.", flush=True)
        from download import main as offline_main
        return offline_main()
    reference = str(options.get("bandcamp_permission_reference", "")).strip()
    if options.get("bandcamp_permission_confirmed") is not True or not reference:
        print("Batch not started: explicit Bandcamp permission and its reference are required. No network requests made.", flush=True)
        return 0
    catalogue = "https://kinggizzard.bandcamp.com/music"
    # Use only ordinary visible album links on the artist catalogue.
    wait_for_memory(lambda stage: print("CATALOGUE:", stage, flush=True))
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            page = browser.new_page()
            response = page.goto(catalogue, wait_until="domcontentloaded", timeout=30000)
            if not response or response.status != 200:
                raise RuntimeError("Catalogue unavailable; no retry")
            page.wait_for_timeout(1000)
            urls = sorted(set(page.locator("a[href]").evaluate_all("""els => els.filter(e => e.getClientRects().length).map(e => e.href)""")))
            urls = sorted({u.split("?")[0].split("#")[0].rstrip("/") for u in urls
                           if urlparse(u).scheme == "https" and urlparse(u).hostname == "kinggizzard.bandcamp.com"
                           and re.fullmatch(r"/album/[a-zA-Z0-9-]+/?", urlparse(u).path)})
        finally:
            browser.close()
    if not urls:
        raise RuntimeError("No official album links discovered")
    old = json.loads(report_path.read_text()) if report_path.exists() else {}
    entries = old.get("albums", {})
    report = {"started_at": now(), "updated_at": now(), "total": len(urls), "state": "running",
              "current": None, "albums": {u: entries.get(u, {"status": "pending"}) for u in urls}}
    def save():
        report["updated_at"] = now()
        report["completed"] = sum(v.get("status") in ("imported", "already_present") for v in report["albums"].values())
        report["remaining"] = report["total"] - report["completed"]
        atomic_json(report_path, report)
    def existing_album(url):
        slug = normalized(urlparse(url).path.rsplit("/", 1)[-1])
        entry = report["albums"][url]
        for marker in DEST.glob("*/.bandcamp-import.json"):
            try:
                data = json.loads(marker.read_text())
                tracks = list(marker.parent.rglob("*.flac"))
                if not tracks or len(tracks) != data.get("tracks"):
                    continue
                if data.get("source_url") == url or (data.get("album") and normalized(data["album"]) == slug) or entry.get("folder") == str(marker.parent):
                    return str(marker.parent)
            except (OSError, ValueError):
                continue
        return None
    save()
    print(f"CATALOGUE: {len(urls)} official album links; report={report_path}", flush=True)
    for i, url in enumerate(urls, 1):
        entry = report["albums"][url]
        label = urlparse(url).path.rsplit("/", 1)[-1]
        found = existing_album(url)
        if found:
            entry.update(status="already_present", folder=found, updated_at=now())
            save()
            print(f"[{i}/{len(urls)}] SKIP {label} | complete {report['completed']}/{len(urls)}", flush=True)
            continue
        report["current"] = url
        entry.update(status="running", started_at=now(), stage="starting")
        start = time.monotonic()
        save()
        print(f"[{i}/{len(urls)}] START {label} | complete {report['completed']}/{len(urls)}", flush=True)
        def progress(stage):
            entry.update(stage=stage, updated_at=now(), elapsed_seconds=round(time.monotonic()-start))
            save()
            print(f"[{i}/{len(urls)}] {label}: {stage} ({entry['elapsed_seconds']}s)", flush=True)
        try:
            # Recover an existing archive for the known collaboration before
            # initiating another network transfer. Full importer validation remains.
            saved = []
            if label == "sketches-of-brunswick-east":
                saved = [a for a in INBOX.glob("*.zip")
                         if "sketchesofbrunswickeast" in normalized(a.stem)]
            if len(saved) > 1:
                raise RuntimeError("Multiple saved Sketches archives; refusing ambiguous import")
            if saved:
                progress("recover previously downloaded archive")
                wait_for_memory(progress, minimum=512)
                status, folder = import_one(saved[0])
                result = {"status": status, "folder": folder, "bytes": saved[0].stat().st_size}
            else:
                result = download_album(url, progress)
            entry.update(result, updated_at=now(), elapsed_seconds=round(time.monotonic()-start))
            marker = Path(result["folder"]) / ".bandcamp-import.json"
            if marker.is_file():
                data = json.loads(marker.read_text())
                data["source_url"] = url
                atomic_json(marker, data)
            save()
            print(f"[{i}/{len(urls)}] DONE {label} | {result['bytes']:,} bytes | complete {report['completed']}/{len(urls)}", flush=True)
        except Exception as exc:
            entry.update(status="failed", error=type(exc).__name__ + ": " + str(exc).splitlines()[0], updated_at=now())
            report["state"] = "paused_low_memory" if isinstance(exc, MemoryPressure) else "stopped_on_error"
            save()
            print(f"[{i}/{len(urls)}] STOP {label}: {entry['error']} | complete {report['completed']}/{len(urls)}; no automatic retry", flush=True)
            return 1
        if i < len(urls):
            print("Sequential batch: 30-second interval before next album.", flush=True)
            time.sleep(30)
    report["current"] = None
    report["state"] = "complete"
    save()
    print(f"FINISHED {report['completed']}/{len(urls)} albums; report={report_path}", flush=True)
    return 0

if __name__ == "__main__":
    sys.exit(main())
