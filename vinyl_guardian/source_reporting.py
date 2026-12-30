"""Deliver attribution to Listening Analytics. Only undelivered notifications live here."""
import hashlib
import json
import os
import tempfile
import sqlite3
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

import requests


class ListenBrainzAuthError(ValueError):
    pass


def submit_listenbrainz(token, artist, title, timestamp, album=None, post=requests.post):
    metadata = {"artist_name": artist, "track_name": title,
                "additional_info": {"media_player": "Vinyl Guardian", "submission_client": "Vinyl Guardian"}}
    if album and album != "Unknown":
        metadata["release_name"] = album
    response = post("https://api.listenbrainz.org/1/submit-listens",
                    headers={"Authorization": "Token " + token, "User-Agent": "VinylGuardian/1.0"},
                    json={"listen_type": "single", "payload": [
                        {"listened_at": int(timestamp), "track_metadata": metadata}]},
                    timeout=15, allow_redirects=False)
    if response.status_code in (401, 403):
        raise ListenBrainzAuthError("ListenBrainz rejected the user token")
    if response.status_code != 200 or response.json().get("status") != "ok":
        raise ValueError("ListenBrainz did not accept the submission")
    return {"source": "vinyl", "timestamp": int(timestamp), "artist": artist, "title": title}


class ListenBrainzAlerts:
    """Persist failure counts and retry one stable HA notification."""
    ID = "vinyl_guardian_listenbrainz"
    MESSAGE = ("Vinyl Guardian cannot submit listens to ListenBrainz. "
               "Your listens remain queued for retry. Check the ListenBrainz user "
               "token in Settings > Apps > Vinyl Guardian > Configuration "
               "and network access. Save and restart after changing the token.")

    def __init__(self, path, log=print, post=requests.post, token=None):
        self.path, self.log, self.post = Path(path), log, post
        self.token = token if token is not None else os.environ.get("SUPERVISOR_TOKEN", "")
        self.failures = 0
        self.active = False
        self.pending = None
        try:
            state = json.loads(self.path.read_text())
            self.failures = int(state.get("failures", 0))
            self.active = bool(state.get("active"))
            self.pending = state.get("pending")
        except (OSError, ValueError, TypeError, AttributeError):
            pass

    def _save(self):
        temp = None
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(mode="w", dir=self.path.parent,
                                             delete=False) as handle:
                temp = handle.name
                json.dump(dict(failures=self.failures, active=self.active,
                               pending=self.pending), handle)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp, self.path)
        except OSError as exc:
            self.log(f"ListenBrainz alert state could not be saved ({type(exc).__name__}).")
        finally:
            if temp and os.path.exists(temp):
                try:
                    os.unlink(temp)
                except OSError:
                    pass

    def flush(self):
        if not self.pending:
            return
        action = self.pending
        payload = {"notification_id": self.ID}
        if action == "create":
            payload.update(title="Vinyl Guardian: ListenBrainz submission failed",
                           message=self.MESSAGE)
        try:
            if not self.token:
                raise ValueError("Home Assistant API token unavailable")
            response = self.post(
                "http://supervisor/core/api/services/persistent_notification/" + action,
                json=payload, headers={"Authorization": "Bearer " + self.token},
                timeout=5, allow_redirects=False)
            if not 200 <= response.status_code < 300:
                raise ValueError("Home Assistant notification not acknowledged")
        except Exception as exc:
            self.log(f"ListenBrainz HA alert delivery pending ({type(exc).__name__}).")
            return
        self.pending = None
        self._save()

    def failure(self, immediate=False):
        self.failures = min(1000000, self.failures + 1)
        if (immediate or self.failures >= 3) and not self.active:
            self.active, self.pending = True, "create"
        self._save()
        self.flush()

    def success(self):
        if self.active or self.pending == "create":
            self.active, self.pending = False, "dismiss"
        self.failures = 0
        self._save()
        self.flush()


class SourceReporter:
    def __init__(self, path, url, token, username, log=print):
        parsed = urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("Use the analyser's HTTP or HTTPS base URL without credentials")
        if not token or not username:
            raise ValueError("Source reporting needs a token and Listening Analytics username")
        self.path = Path(path)
        self._last_pending = None
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.url = url.rstrip("/") + "/api/source-reports"
        self.token, self.username, self.log = token, username, log
        with self.connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS pending (
                id TEXT PRIMARY KEY, payload TEXT NOT NULL, created INTEGER NOT NULL)""")

    def connect(self):
        # contextlib.closing plus transaction ensures connections are closed.
        from contextlib import contextmanager
        @contextmanager
        def connection():
            db = sqlite3.connect(self.path, timeout=10)
            try:
                with db:
                    yield db
            finally:
                db.close()
        return connection()

    def enqueue(self, report):
        payload = json.dumps(dict(report, username=self.username), sort_keys=True)
        key = hashlib.sha256(payload.encode()).hexdigest()
        with self.connect() as db:
            db.execute("INSERT OR IGNORE INTO pending VALUES (?,?,?)",
                       (key, payload, int(time.time())))

    def flush(self, post=requests.post):
        with self.connect() as db:
            rows = db.execute("SELECT id,payload FROM pending ORDER BY created,id LIMIT 20").fetchall()
        if not rows and self._last_pending != 0:
            self.log("Listening Analytics attribution queue empty.")
            self._last_pending = 0
        for key, payload in rows:
            try:
                response = post(self.url, json=json.loads(payload),
                                headers={"Authorization": "Bearer " + self.token},
                                timeout=10, allow_redirects=False)
                if response.status_code != 200 or response.json().get("ok") is not True:
                    raise ValueError("Notification was not acknowledged")
                with self.connect() as db:
                    db.execute("DELETE FROM pending WHERE id=?", (key,))
            except Exception as exc:
                # Exceptions/URLs/headers can contain credentials; log only type.
                self._last_pending = len(rows)
                self.log(f"Listening Analytics notification pending ({type(exc).__name__}); will retry.")
                return False
        if rows:
            self._last_pending = len(rows)
            self.log(f"Listening Analytics acknowledged {len(rows)} vinyl report(s).")
        return True

    def start(self):
        def run():
            delay = 30
            while True:
                try:
                    delivered = self.flush()
                except Exception as exc:
                    self.log(f"Listening Analytics queue unavailable ({type(exc).__name__}); will retry.")
                    delivered = False
                delay = 30 if delivered else min(delay * 2, 300)
                time.sleep(delay)
        threading.Thread(target=run, name="listening-source-reports", daemon=True).start()
