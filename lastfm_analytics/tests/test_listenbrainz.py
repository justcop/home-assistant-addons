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



def test_playback_source_metadata_updates_existing_occurrence(tmp_path):
    from analytics.listenbrainz import decode_listen
    from analytics.insights import SOURCE_SQL, source_scope
    db = Database(tmp_path / "history.sqlite3")
    db.apply_window(0, 100, [row(99)], checkpoint={"import": {"complete": True}, "watermark": 100})
    db.apply_window(100, 102, [row(100)])
    with db.connect() as conn:
        original_id = conn.execute("SELECT id FROM scrobbles WHERE ts=100").fetchone()[0]
    revision = db.meta("analysis_revision")
    listen = {"listened_at": 100, "track_metadata": {"artist_name": "Artist",
        "track_name": "Song", "release_name": "Album",
        "additional_info": {"music_service": "spotify.com"}}}
    decoded = decode_listen(listen)
    client = Mock()
    client.read_window.return_value = [decoded]
    CutoverImporter(db, client, 100).update(7, 102)
    with db.connect() as conn:
        assert [tuple(r) for r in conn.execute(
            f"SELECT id, {SOURCE_SQL} FROM scrobbles s WHERE active=1 ORDER BY ts"
        )] == [(original_id - 1, "unknown"), (original_id, "spotify")]
        where, params = source_scope({"source": "spotify"})
        assert conn.execute("SELECT COUNT(*) FROM scrobbles s WHERE active=1" + where, params).fetchone()[0] == 1
    assert db.meta("analysis_revision") > revision
    revision = db.meta("analysis_revision")
    CutoverImporter(db, client, 100).update(7, 102)
    assert db.meta("analysis_revision") == revision
    listen["track_metadata"]["additional_info"] = {"submission_client": "Vinyl Guardian"}
    assert decode_listen(listen)["raw"]["playback_source"] == "vinyl"
    listen["track_metadata"]["additional_info"] = {"spotify_id": "recording-link-only"}
    assert decode_listen(listen)["raw"]["playback_source"] == "unknown"
