"""ListenBrainz incremental history, isolated from frozen Last.fm history."""
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter

from .db import identity


class ListenBrainzError(Exception):
    """A credential-free provider error."""


def playback_source(extra):
    """Only explicit playback metadata establishes a source."""
    def field(key):
        value = extra.get(key)
        return value.strip().casefold() if isinstance(value, str) else ""
    if any(field(key) == "vinyl guardian" for key in ("media_player", "submission_client")):
        return "vinyl"
    if field("music_service") == "spotify.com" or field("music_service_name") == "spotify":
        return "spotify"
    return "unknown"


def decode_listen(item, playing=False):
    meta = item["track_metadata"]
    artist, title = meta["artist_name"], meta["track_name"]
    album = meta.get("release_name") or ""
    if not all(isinstance(v, str) for v in (artist, title, album)) or not artist.strip() or not title.strip():
        raise ValueError("Invalid ListenBrainz metadata")
    row = {"artist": artist, "title": title, "album": album}
    if not playing:
        ts = item["listened_at"]
        if not isinstance(ts, int) or ts < 0:
            raise ValueError("Invalid ListenBrainz timestamp")
        extra = meta.get("additional_info") or {}
        mapped = meta.get("mbid_mapping") or {}
        row.update(ts=ts, raw={"mbid": mapped.get("recording_mbid") or extra.get("recording_mbid") or "",
                                "playback_source": playback_source(extra)})
    return row


class ListenBrainz:
    COUNT = 1000
    def __init__(self, username, token="", stop=None, opener=None):
        self.username, self.token = username, token
        self.stop = stop or threading.Event()
        self.opener = opener or urllib.request.urlopen

    def get(self, endpoint, **params):
        if not self.username:
            raise ListenBrainzError("Configure the ListenBrainz username.")
        url = "https://api.listenbrainz.org/1/user/" + urllib.parse.quote(self.username, safe="") + "/" + endpoint
        if params:
            url += "?" + urllib.parse.urlencode(params)
        headers = {"User-Agent": "ListeningAnalytics/1.0 (Home Assistant companion)"}
        if self.token:
            headers["Authorization"] = "Token " + self.token
        for attempt in range(4):
            if self.stop.is_set():
                raise ListenBrainzError("Sync stopped.")
            try:
                with self.opener(urllib.request.Request(url, headers=headers), timeout=20) as response:
                    body = response.read(16 * 1024 * 1024 + 1)
                if len(body) > 16 * 1024 * 1024:
                    raise ListenBrainzError("ListenBrainz response too large.")
                payload = json.loads(body)["payload"]
                items = payload["listens"]
                if not isinstance(items, list):
                    raise ValueError
                return items
            except urllib.error.HTTPError as exc:
                if exc.code not in (429, 500, 502, 503, 504):
                    raise ListenBrainzError(f"ListenBrainz HTTP {exc.code}; check account configuration.") from None
                delay = 30 if exc.code == 429 else 2 ** attempt
                try:
                    delay = min(120, max(delay, int(exc.headers.get("Retry-After", delay))))
                except (ValueError, TypeError, AttributeError):
                    pass
            except (OSError, ValueError, TypeError, KeyError):
                delay = 2 ** attempt
            if attempt < 3 and self.stop.wait(delay):
                raise ListenBrainzError("Sync stopped.")
        raise ListenBrainzError("ListenBrainz unavailable; history unchanged.")

    def playing_now(self):
        items = self.get("playing-now")
        return decode_listen(items[0], playing=True) if items else None

    def read_window(self, start, end):
        rows, cursor = [], end
        for _ in range(12):
            page = [decode_listen(item) for item in self.get("listens", max_ts=cursor, count=self.COUNT)]
            if len(page) > self.COUNT or any(r["ts"] >= cursor for r in page) or any(a["ts"] < b["ts"] for a, b in zip(page, page[1:])):
                raise ListenBrainzError("Invalid ListenBrainz page ordering.")
            if not page:
                return rows
            oldest = page[-1]["ts"]
            if len(page) < self.COUNT or oldest < start:
                rows.extend(r for r in page if start <= r["ts"] < end)
                return rows
            # The exclusive cursor could otherwise skip additional listens at the
            # same second. Re-fetch that second, discarding it from this page.
            rows.extend(r for r in page if start <= r["ts"] and r["ts"] > oldest)
            next_cursor = oldest + 1
            if next_cursor >= cursor:
                raise ListenBrainzError("Too many listens at one timestamp; no history changed.")
            cursor = next_cursor
        raise ListenBrainzError("History window too large; use smaller windows.")


class CutoverImporter:
    WINDOW = 86400

    def __init__(self, db, client, cutover, stop=None, progress=None):
        self.db, self.client, self.cutover = db, client, cutover
        self.stop = stop or threading.Event()
        self.progress = progress or (lambda **kwargs: None)

    def update(self, reconcile_days, now):
        saved = self.db.meta("listenbrainz_cutover")
        if saved and saved != self.cutover:
            raise ListenBrainzError("The historical cutover cannot be changed.")
        if not self.db.meta("import", {}).get("complete"):
            raise ListenBrainzError("Complete the original historical import before switching providers.")
        if not saved:
            watermark = self.db.meta("watermark", 0)
            if watermark < self.cutover:
                raise ListenBrainzError("Final Last.fm historical sync has not reached the cutover.")
            if watermark > self.cutover:
                raise ListenBrainzError("Existing Last.fm history extends beyond the cutover; choose a later date before switching.")
            self.db.set_meta("listenbrainz_cutover", self.cutover)
        if now <= self.cutover:
            return
        watermark = self.db.meta("listenbrainz_watermark", self.cutover)
        start = max(self.cutover, min(watermark, now - reconcile_days * 86400))
        while start < now:
            if self.stop.is_set():
                raise ListenBrainzError("Sync stopped.")
            end = min(start + self.WINDOW, now)
            self.progress(phase="syncing", window_start=start, window_end=end)
            first = self.client.read_window(start, end)
            second = self.client.read_window(start, end)
            def attributed_identity(row):
                return identity(row), row.get("raw", {}).get("playback_source", "unknown")
            if Counter(map(attributed_identity, first)) != Counter(map(attributed_identity, second)):
                raise ListenBrainzError("ListenBrainz history changed during sync; retrying later.")
            second.sort(key=attributed_identity)
            self.db.apply_window(start, end, second, reconcile=True,
                                 checkpoint={"listenbrainz_watermark": max(watermark, end)})
            start = end
        self.db.set_meta("last_sync", now)
