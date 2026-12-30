"""Physical-side evidence. No catalogue entry alone can produce a listen."""
import hashlib
import json
import re
import time
from collections import OrderedDict, deque
from statistics import median
from threading import Lock

from track_reasoning import identity_key, scrobble_identity_confident


def normal(value):
    return " ".join(re.findall(r"\w+", str(value or "").casefold()))


def credit(credits):
    return "".join((c.get("name") or c.get("artist", {}).get("name", "")) +
                   c.get("joinphrase", "") for c in credits or [] if isinstance(c, dict))


def layouts(release):
    """Reject partially numbered media and non-vinyl bonus discs."""
    sides = []
    for medium in release.get("media", []):
        if "vinyl" not in str(medium.get("format")).lower():
            continue
        grouped = {}
        for item in medium.get("tracks", []):
            number = re.fullmatch(r"([A-Z])\s*(\d+)", str(item.get("number", "")).upper())
            rec = item.get("recording") or {}
            artist = credit(item.get("artist-credit") or rec.get("artist-credit") or release.get("artist-credit"))
            title = item.get("title") or rec.get("title")
            if not (number and artist and title):
                break
            side = grouped.setdefault(number[1], [])
            if int(number[2]) != len(side) + 1:
                break
            length = float(item.get("length") or rec.get("length") or 0) / 1000
            side.append(dict(title=title, artist=artist, album=release["title"],
                             duration=length if 0 < length < 7200 else 0))
        else:
            for letter, tracks in grouped.items():
                sides.append(dict(disc=medium.get("position", 1), side=letter, tracks=tracks,
                                  mbid=release["id"], back=bool((release.get("cover-art-archive") or {}).get("back"))))
    for i, side in enumerate(sides):
        side["following"] = sides[i+1]["side"] if i+1 < len(sides) else None
    return sides


class Catalogue:
    def __init__(self, fetch, log):
        self.fetch, self.log = fetch, log
        self.cache = OrderedDict()
        self.lock = Lock()

    def candidates(self, track):
        album = str(track.get("album") or "")
        if normal(album) in ("", "unknown"):
            return []
        key = normal(album)
        with self.lock:
            if key in self.cache and self.cache[key][0] > time.monotonic():
                return self.cache[key][1]
            sides = []
            try:
                query = 'release:' + json.dumps(album, ensure_ascii=False) + (
                    ' AND format:(Vinyl OR 12Vinyl OR 10Vinyl OR 7Vinyl OR 12*Vinyl OR 10*Vinyl OR 7*Vinyl)')
                results = self.fetch("release/", {"query": query, "limit": 40})
                releases = [r for r in results.get("releases", [])
                            if normal(r.get("title")) == key and re.fullmatch(
                                r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", str(r.get("id")))]
                releases.sort(key=lambda r: (normal(credit(r.get("artist-credit"))) != normal(track.get("artist")),
                                             r.get("country") not in ("GB", "XW", "US")))
                # Sample distinct physical arrangements before additional pressings.
                seen = set()
                unique, other = [], []
                for r in releases:
                    shape = tuple((m.get("format"), m.get("track-count")) for m in r.get("media", []))
                    (other if shape in seen else unique).append(r)
                    seen.add(shape)
                for r in (unique + other)[:5]:
                    detail = self.fetch("release/" + r["id"], {"inc": "recordings+artist-credits"})
                    sides.extend(layouts(detail))
            except Exception as exc:
                self.log(f"Vinyl side lookup unavailable ({type(exc).__name__}). Keeping audio recognition.")
            self.cache[key] = time.monotonic() + (21600 if sides else 300), sides
            if len(self.cache) > 48:
                self.cache.popitem(last=False)
            return sides


def locate(sides, history):
    """Return only a layout shared by the best matching sequences, never a guessed pressing."""
    if not history:
        return {}
    now = history[-1]
    ranked = []
    for side in sides:
        tracks = side["tracks"]
        keys = [identity_key(t) for t in tracks]
        for idx, key in enumerate(keys):
            if key != identity_key(now):
                continue
            pos, evidence, gap = idx, 1, None
            for prev in reversed(history[:-1]):
                if not scrobble_identity_confident(prev):
                    break
                if pos and keys[pos-1] == identity_key(prev):
                    pos -= 1
                elif pos >= 2 and keys[pos-2] == identity_key(prev):
                    if pos == idx:
                        gap = tracks[pos-1]
                    pos -= 2
                else:
                    break
                evidence += 1
            ranked.append((evidence, side, idx, gap))
    if not ranked:
        return {}
    best = max(r[0] for r in ranked)
    winners = [r for r in ranked if r[0] == best]
    patterns = {(s["disc"], s["side"], i, tuple(map(identity_key, s["tracks"])))
                for _, s, i, _ in winners}
    if len(patterns) != 1:
        return {"layout_candidates": len(patterns)}
    _, side, index, gap = winners[0]
    tracks = side["tracks"]
    result = dict(side=side["side"], disc=side["disc"], side_position=index+1,
                  side_count=len(tracks), side_evidence=best, layout_candidates=1,
                  side_track=tracks[index], side_next=tracks[index+1] if index+1 < len(tracks) else None)
    result["side_key"] = hashlib.sha256(json.dumps(list(map(identity_key, tracks))).encode()).hexdigest()[:10]
    if len({s["following"] for _, s, _, _ in winners}) == 1:
        result["following_side"] = side["following"]
    totals = [sum(t["duration"] for t in s["tracks"][index:])
              for _, s, _, _ in winners if all(t["duration"] for t in s["tracks"][index:])]
    if len(totals) == len(winners) and max(totals) - min(totals) <= 15:
        result["side_remaining_at_start"] = round(median(totals))
    back = next((s["mbid"] for _, s, _, _ in winners if s["back"]), None)
    if back:
        result["sleeve_back"] = f"https://coverartarchive.org/release/{back}/back-500"
    if gap and scrobble_identity_confident(now) and gap["duration"] > 30:
        prev = history[-2]
        if prev.get("recognition_conflicts") or now.get("recognition_conflicts"):
            return result
        start = prev["start_timestamp"] + (prev.get("duration") or 0)
        if prev.get("duration_known") and abs(now["start_timestamp"] - start - gap["duration"]) <= 12:
            result["gap_candidate"] = dict(gap, start_timestamp=start)
    return result


class SideMemory:
    """Keep only sparse, non-overlapping excerpts in RAM. Forget them on lift/runout."""
    def __init__(self):
        self.lock = Lock()
        self.epoch = 0
        self.clips = deque(maxlen=24)
        self.history = deque(maxlen=24)
        self.last_music = self.last_clip = 0

    def reset(self):
        with self.lock:
            self.epoch += 1
            self.history.clear()
            self.clips.clear()
            self.last_music = self.last_clip = 0

    def observe(self, now, playing, ended, extract):
        if ended or (self.last_music and now - self.last_music > 30):
            if self.last_music or self.history:
                self.reset()
            return
        if playing:
            if not self.last_music:
                self.last_clip = now
            self.last_music = now
            if now - self.last_clip >= 20:
                raw = extract(now - 8, now)
                with self.lock:
                    self.clips.append((now - 8, raw))
                    self.last_clip = now

    def remember(self, track):
        with self.lock:
            if self.history and self.history[-1]["session_start_time"] == track["session_start_time"]:
                self.history.pop()
            self.history.append(dict(track))
            return self.epoch, list(self.history)

    def confirm_gap(self, candidate, epoch, recognize):
        start, duration = candidate["start_timestamp"], candidate["duration"]
        with self.lock:
            clips = [(t, data) for t, data in self.clips if start + 3 <= t <= start + duration - 11]
        if len(clips) < 2 or clips[-1][0] - clips[0][0] + 8 < min(duration/2, 240):
            return False
        for t, data in (clips[0], clips[-1]):
            if epoch != self.epoch:
                return False
            heard, trim = recognize(data)
            if not heard or identity_key(heard) != identity_key(candidate):
                return False
            try:
                offset = float(heard["offset_seconds"])
            except (TypeError, KeyError, ValueError):
                return False
            if not (0 <= offset < duration and abs(t + trim - offset - start) <= 6):
                return False
        return epoch == self.epoch
