"""One ordinary browser checkout for an artist-authorized free album."""
import re
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright, TimeoutError as PWTimeout
from download import BASE, DEST, INBOX, MIN_FREE, import_one

URL = "https://kinggizzard.bandcamp.com/album/12-bar-bruise"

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

def main():
    if not BASE.is_dir() or BASE.is_symlink() or shutil.disk_usage(BASE).free < MIN_FREE:
        raise RuntimeError("External media storage unavailable or too full")
    DEST.mkdir(parents=True, exist_ok=True)
    INBOX.mkdir(parents=True, exist_ok=True)
    if any(DEST.glob("12 Bar Bruise*/.bandcamp-import.json")):
        print("Test album already imported; no network request.", flush=True)
        return 0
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
            if blocked:
                raise RuntimeError("Bandcamp access restriction; stopping without retries")
        def download_page():
            for candidate in reversed(context.pages):
                if candidate.is_closed():
                    continue
                if candidate.get_by_text(re.compile(r"download now", re.I)).count():
                    return candidate
            return None
        try:
            stage("album page")
            response = page.goto(URL, wait_until="domcontentloaded")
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
            failure = download.failure()
            check()
            if failure:
                raise RuntimeError("Browser reported download failure: " + failure)
            name = Path(download.suggested_filename).name
            if not name.lower().endswith(".zip"):
                raise RuntimeError("Expected album ZIP; received unexpected file type")
            archive = INBOX / name
            if archive.exists():
                raise FileExistsError("Archive already exists; refusing overwrite")
            staged = Path(work) / "completed.zip"
            download.save_as(staged)
            if not zipfile.is_zipfile(staged):
                raise RuntimeError("Downloaded file is not a ZIP")
            staged.rename(archive)
            stage("validate and import official album ZIP")
            with zipfile.ZipFile(archive) as z:
                if not any(n.lower().endswith(".flac") for n in z.namelist()):
                    print(f"Official archive saved to {archive}; no FLAC found, retained without importing.", flush=True)
                    return 1
            status, folder = import_one(archive)
            print(f"Browser download succeeded: {status} -> {folder}", flush=True)
            return 0
        except Exception as exc:
            print(f"Browser test stopped: {type(exc).__name__}: {str(exc).splitlines()[0]}", flush=True)
            return 1
        finally:
            context.close()
            browser.close()

if __name__ == "__main__":
    sys.exit(main())
