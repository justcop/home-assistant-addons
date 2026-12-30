import sqlite3
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from source_reporting import SourceReporter


def test_retry_restart_duplicate_and_acknowledgement(tmp_path):
    path = tmp_path / "pending.sqlite3"
    reporter = SourceReporter(path, "http://analyser:8099", "secret", "Justin", log=lambda _: None)
    row = {"source": "vinyl", "timestamp": 1000, "artist": "Beatles", "title": "Come Together"}
    reporter.enqueue(row); reporter.enqueue(row)
    assert reporter.flush(Mock(side_effect=TimeoutError)) is False
    reporter = SourceReporter(path, "http://analyser:8099", "secret", "Justin", log=lambda _: None)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT COUNT(*) FROM pending").fetchone()[0] == 1
    # Neither a redirect nor an HTML login response acknowledges delivery.
    assert reporter.flush(Mock(return_value=SimpleNamespace(status_code=302))) is False
    post = Mock(return_value=SimpleNamespace(status_code=200, json=lambda: {"ok": True}))
    assert reporter.flush(post)
    assert post.call_args.kwargs["json"]["username"] == "Justin"
    assert post.call_args.kwargs["allow_redirects"] is False
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT COUNT(*) FROM pending").fetchone()[0] == 0


def test_reporter_rejects_credential_urls(tmp_path):
    for url in ("file:///tmp/secret", "http://user:password@host", "http://host?token=secret"):
        with pytest.raises(ValueError):
            SourceReporter(tmp_path / "pending.sqlite3", url, "token", "Justin")


def test_listenbrainz_submission():
    from source_reporting import submit_listenbrainz
    from unittest.mock import Mock
    post = Mock(return_value=Mock(status_code=200, json=lambda: {"status": "ok"}))
    result = submit_listenbrainz("test-token", "Artist", "Song", 1234, "Album", post=post)
    assert result == {"source": "vinyl", "timestamp": 1234, "artist": "Artist", "title": "Song"}
    args, kwargs = post.call_args
    assert args[0] == "https://api.listenbrainz.org/1/submit-listens"
    assert kwargs["headers"]["Authorization"] == "Token test-token"
    assert kwargs["json"]["payload"][0]["listened_at"] == 1234
    assert kwargs["json"]["payload"][0]["track_metadata"]["release_name"] == "Album"
    assert kwargs["allow_redirects"] is False


def test_listenbrainz_alert_threshold_dedup_and_recovery(tmp_path):
    from source_reporting import ListenBrainzAlerts
    from unittest.mock import Mock
    post = Mock(return_value=Mock(status_code=200))
    path = tmp_path / "alert.json"
    alerts = ListenBrainzAlerts(path, post=post, token="ha-test")
    alerts.failure()
    alerts.failure()
    post.assert_not_called()
    alerts.failure()
    assert alerts.active and post.call_count == 1
    assert post.call_args.args[0].endswith("/create")
    assert post.call_args.kwargs["json"]["notification_id"] == alerts.ID
    alerts = ListenBrainzAlerts(path, post=post, token="ha-test")
    alerts.failure()
    assert post.call_count == 1
    alerts.success()
    assert not alerts.active and alerts.failures == 0
    assert post.call_count == 2
    assert post.call_args.args[0].endswith("/dismiss")


def test_listenbrainz_alert_retries_after_ha_unavailable(tmp_path):
    from source_reporting import ListenBrainzAlerts
    from unittest.mock import Mock
    post = Mock(side_effect=[OSError("unavailable"), Mock(status_code=200), Mock(status_code=200)])
    path = tmp_path / "alert.json"
    alerts = ListenBrainzAlerts(path, post=post, token="ha-test")
    alerts.failure(immediate=True)
    assert alerts.pending == "create"
    alerts = ListenBrainzAlerts(path, post=post, token="ha-test")
    alerts.failure()
    assert alerts.pending is None and alerts.active
    alerts.success()
    assert post.call_count == 3


def test_listenbrainz_auth_error_is_actionable():
    from source_reporting import submit_listenbrainz, ListenBrainzAuthError
    from unittest.mock import Mock
    import pytest
    post = Mock(return_value=Mock(status_code=401))
    with pytest.raises(ListenBrainzAuthError, match="rejected the user token"):
        submit_listenbrainz("invalid", "Artist", "Song", 1234, post=post)


def test_reporter_shows_recovery_without_exposing_metadata_or_repeating(tmp_path):
    messages = []
    reporter = SourceReporter(tmp_path/"reports", "http://analyser:8099", "secret",
                              "account", log=messages.append)
    reporter.enqueue({"source":"vinyl","timestamp":1234,"title":"private title"})
    assert not reporter.flush(Mock(side_effect=TimeoutError))
    assert reporter.flush(Mock(return_value=Mock(status_code=200,json=lambda:{"ok":True})))
    assert reporter.flush() and reporter.flush()
    assert "acknowledged 1" in messages[-2]
    assert sum("queue empty" in message for message in messages) == 1
    assert not any("private" in message or "secret" in message for message in messages)
