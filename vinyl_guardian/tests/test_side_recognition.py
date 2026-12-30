from itertools import permutations
from unittest.mock import Mock
import pytest

from scrobble_dispatcher import ScrobbleDispatcher
from side_catalogue import Catalogue, SideMemory, layouts, locate
from track_reasoning import TrackMonitor, inferred_start, schedule_recheck
from turntable_health import TurntableHealth, trends


def song(title, start=100):
    return dict(artist="Radiohead", title=title, album="Kid A", duration=180,
                start_timestamp=start, session_start_time=start,
                recognition_confidence="high", duration_known=True)


def release(side="D"):
    return {"id": "ae736fda-d592-4c8e-a6cd-d6b530b1b13f", "title": "Kid A",
            "cover-art-archive": {"back": True}, "artist-credit": [{"name": "Radiohead"}],
            "media": [{"position": 2, "format": '12" Vinyl',
                       "tracks": [{"number": side+str(n), "length": 180000, "title": name}
                                  for n, name in enumerate(("Idioteque", "Morning Bell", "Motion Picture Soundtrack"), 1)]}]}


@pytest.mark.parametrize("order", list(permutations((3, 5, 10))))
@pytest.mark.parametrize("answers,extra,expected", [
    ("AAB", "B", "successor"), ("ABA", None, "continuation"),
    ("BBB", None, "successor"), ("AAB", None, "boundary_unresolved"),
    ("ABC", None, "boundary_unresolved"), ("AAA", None, "continuation")])
def test_delivery_order(order, answers, extra, expected):
    current = dict(song("A"), expected_next=song("B"))
    monitor = TrackMonitor()
    monitor.begin_track(current)
    monitor.start_boundary(280, "expected_end", "strong")
    requests = {r["stage"]: r for r in monitor.due_requests(290, current)}
    assert requests[10]["start"] == requests[5]["end"]
    for stage in order:
        answer = answers[(3,5,10).index(stage)]
        result = monitor.record_result(requests[stage]["id"], song(answer))
    if monitor.boundary_active():
        r = monitor.due_requests(297, current)[0]
        assert r["start"] == requests[10]["end"]
        result = monitor.record_result(r["id"], song(extra) if extra else None)
    assert result["action"] == expected
    assert not monitor.boundary_active()


def test_offset_and_reacquisition_preserve_original_end():
    assert inferred_start({"offset_seconds": 11}, 125, 1, 120) == 115
    for n in (None, -1, 999, "bad", float("nan")):
        assert inferred_start({"offset_seconds": n}, 125, 1, 120) == 120
    track = song("A")
    schedule_recheck(track, 290, True)
    schedule_recheck(track, 310, False)
    assert track["reacquiring"] and track["catalogue_end"] == 280
    assert track["boundary_check_at"] == 315


def test_lookup_cached_and_ambiguous_editions_do_not_invent_sides():
    fetch = Mock(side_effect=[{"releases": [release()]}, release()])
    catalog = Catalogue(fetch, print)
    history = [song("Idioteque")]
    sides = catalog.candidates(history[0])
    assert catalog.candidates(history[0]) == sides and fetch.call_count == 2
    info = locate(sides, history)
    assert info["side_next"]["title"] == "Morning Bell"
    assert info["side"] == "D" and info["side_remaining_at_start"] == 540
    assert "sleeve_back" in info
    other = release("B")
    other["media"][0]["tracks"][1]["title"] = "Alternative"
    choices = sides + layouts(other)
    assert locate(choices, history) == {"layout_candidates": 2}
    info = locate(choices, history+[song("Morning Bell", 280)])
    assert info["side_evidence"] == 2 and info["side"] == "D"
    assert locate(sides, [song("Different")]) == {}


def test_no_fabricated_track_numbers_or_non_vinyl_bonus_tracks():
    for key, value in [("format", "CD"), ("format", None)]:
        item = release()
        item["media"][0][key] = value
        assert not layouts(item)
    item = release()
    item["media"][0]["tracks"][1]["number"] = "2"
    assert not layouts(item)


def test_retrospective_gap_has_strict_audio_and_timing_requirements():
    history = [song("Idioteque"), song("Motion Picture Soundtrack",460)]
    candidate = locate(layouts(release()), history)["gap_candidate"]
    assert candidate["title"] == "Morning Bell"
    history[-1]["start_timestamp"] -= 60
    assert "gap_candidate" not in locate(layouts(release()), history)
    memory = SideMemory()
    for stamp in range(280,460,20):
        memory.observe(stamp, True, False, lambda a,b: a)
    epoch, _ = memory.remember(history[0])
    def heard(t):
        return dict(song("Morning Bell"), offset_seconds=t-280), 0
    assert memory.confirm_gap(candidate, epoch, heard)
    assert not memory.confirm_gap(candidate, epoch, lambda t: (None, 0))
    assert not memory.confirm_gap(candidate, epoch, lambda t: (song("Unrelated"), 0))
    assert not memory.confirm_gap(candidate, epoch, lambda t: (dict(song("Morning Bell"), offset_seconds=5), 0))
    memory.observe(461, False, True, None)
    assert not memory.clips and not memory.history
    assert not memory.confirm_gap(candidate, epoch, heard)


def test_old_pending_is_retained_across_restart_without_blocking_new_plays(tmp_path):
    path = tmp_path / "queue"
    send = Mock(return_value=True)
    before = ScrobbleDispatcher(path, send, autostart=False)
    old = before.submit(song("Earlier"))
    before.close()
    now = ScrobbleDispatcher(path, send, autostart=False, earliest_timestamp=200)
    now.submit(song("New",300))
    assert now.process_due()
    assert send.call_count == 1 and send.call_args.args[1] == "New"
    assert not now.process_due() and now.held_count == 1 and now.is_pending(old)
    assert now._next_wait() > 30


def test_observation_persists_and_counts_only_locked_runout(tmp_path):
    path = tmp_path / "health"
    health = TurntableHealth(path)
    frame = dict(turntable_on=True, music_active=True, runout_locked=False, crest=3, status="Playing")
    health.observe(frame, 100, 120, "usb", song("A"))
    frame.update(runout_locked=True, music_active=False, runout_candidate_accepted=True,
                 runout_support=7, runout_rpm="45", runout_estimated_rpm=45.21, runout_phase_jitter_ms=9)
    health.observe(frame, 115, 15, "usb", None)
    frame.update(turntable_on=False, runout_locked=False, status="Off")
    health.observe(frame, 116, 1, "usb", None)
    assert health.snapshot()["last_runout_s"] == 15 and health.snapshot()["rpm"] == 45.21
    assert TurntableHealth(path).rows == health.rows
    assert trends(health.rows, "other")["sides"] == 0
    path.write_text("invalid")
    assert TurntableHealth(path).read_only


def test_cross_record_warning_needs_separate_baselines():
    rows = [dict(input="usb", music=200, runout=10, record=record, clicks_min=rate,
                 idle_db=-65 if rate==1 else -57) for rate in (1,1,6) for record in "ABC"]
    assert "stylus" not in trends(rows[:-1],"usb")["status"]
    result = trends(rows,"usb")
    assert "stylus" in result["status"] and result["noise_change_db"] == 8
