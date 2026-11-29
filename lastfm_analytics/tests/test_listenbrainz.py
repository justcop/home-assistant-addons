from collections import Counter
from unittest.mock import Mock

import pytest

from analytics.db import Database
from analytics.listenbrainz import ListenBrainz, CutoverImporter, ListenBrainzError


def row(ts, title="Song"):
    return dict(ts=ts, artist="Artist", title=title, album="Album", raw={})


def test_cutover_never_reconciles_legacy_history(tmp_path):
    db = Database(tmp_path / "history.sqlite3")
    db.apply_window(0, 100, [row(99)], checkpoint={
        "import": {"complete": True}, "watermark": 100})
    client = Mock()
    client.read_window.return_value = [row(100)]
    importer = CutoverImporter(db, client, 100)
    importer.update(7, 102)
    importer.update(7, 102)
    with db.connect() as conn:
        assert [tuple(r) for r in conn.execute("SELECT ts, active FROM scrobbles ORDER BY ts")] == [(99, 1), (100, 1)]
    client.read_window.return_value = []
    importer.update(7, 102)
    with db.connect() as conn:
        assert [tuple(r) for r in conn.execute("SELECT ts, active FROM scrobbles ORDER BY ts")] == [(99, 1), (100, 0)]
    assert db.meta("listenbrainz_cutover") == 100
    with pytest.raises(ListenBrainzError):
        CutoverImporter(db, client, 99).update(7, 102)


def test_cutover_refuses_gap(tmp_path):
    db = Database(tmp_path / "history.sqlite3")
    db.set_meta("import", {"complete": True})
    db.set_meta("watermark", 99)
    client = Mock()
    with pytest.raises(ListenBrainzError, match="historical sync"):
        CutoverImporter(db, client, 100).update(7, 102)
    client.read_window.assert_not_called()


def test_pagination_preserves_shared_boundary():
    def listen(ts, title):
        return {"listened_at": ts, "track_metadata": {
            "artist_name": "Artist", "track_name": title, "release_name": "Album"}}
    client = ListenBrainz("listener")
    client.COUNT = 3
    client.get = Mock(side_effect=[
        [listen(105, "A"), listen(104, "B"), listen(104, "C")],
        [listen(104, "B"), listen(104, "C"), listen(103, "D")],
        [listen(103, "D"), listen(99, "Old")],
    ])
    rows = client.read_window(100, 106)
    assert Counter(r["title"] for r in rows) == Counter("ABCD")
    assert [c.kwargs["max_ts"] for c in client.get.call_args_list] == [106, 105, 104]


def test_unstable_listens_are_not_committed(tmp_path):
    db = Database(tmp_path / "history.sqlite3")
    db.set_meta("import", {"complete": True})
    db.set_meta("watermark", 100)
    client = Mock()
    client.read_window.side_effect = [[row(100)], []]
    with pytest.raises(ListenBrainzError, match="changed"):
        CutoverImporter(db, client, 100).update(7, 102)
    assert db.meta("listenbrainz_watermark") is None
