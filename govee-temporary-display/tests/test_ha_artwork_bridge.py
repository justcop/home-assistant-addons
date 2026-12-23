"""HA event uploads use the same external gallery and protect other display owners."""
import base64
import builtins
import importlib
import tempfile
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch
import artwork_store as store

class BridgeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Import the production entry point without real network, threads or /data access.
        real_open=builtins.open
        from io import StringIO
        def open_mock(path,*args,**kwargs):
            if path=="/data/options.json":
                return StringIO('{"host":"127.0.0.1","max_timeout":3600}')
            return real_open(path,*args,**kwargs)
        with patch("builtins.open",side_effect=open_mock), patch("reactive.ensure_ssh_key",return_value="test"), patch("threading.Thread.start"), patch("http.server.ThreadingHTTPServer"):
            cls.app=importlib.import_module("run")
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root=Path(self.tmp.name)
        images=root/"images"
        images.mkdir()
        for p in (patch.multiple(store,ROOT=root,IMAGES=images,MANIFEST=root/"gallery.json",
                                 SEEDS=(),_mounted=lambda:True,_ensure_storage=lambda:root),
                  patch.object(self.app,"ha_art_report"),patch.object(self.app,"ha_art_notify"),
                  patch.object(self.app,"ha_music_allowed",return_value=True)):
            p.start()
            self.addCleanup(p.stop)
        self.app.clear()
        self.app.countdown.status["active"]=False
        self.payload={"request_id":"test-12345678","name":"New artwork","timeout":60,
                      "frames_zlib_base64":base64.b64encode(zlib.compress(bytes([22,33,44])*1664)).decode()}
    def test_event_roundtrip_play_and_duplicate(self):
        self.app.handle_ha_artwork(self.payload)
        self.assertEqual(self.app.state["owner"],"ha_music")
        self.assertEqual(self.app.snapshot(),bytes([22,33,44])*1664)
        self.assertEqual(self.app.ha_art_report.call_args.args,("playing",))
        item=store.gallery()["items"][0]
        self.assertEqual(item["ha_request_id"],self.payload["request_id"])
        self.app.handle_ha_artwork(self.payload)
        self.assertEqual(len(store.gallery()["items"]),1)
        self.assertEqual(store.gallery()["items"][0]["id"],item["id"])
        other=dict(self.payload,request_id="test-87654321")
        self.app.handle_ha_artwork(other)
        self.assertEqual(len(store.gallery()["items"]),2)
    def test_save_without_taking_an_active_countdown(self):
        self.app.countdown.status["active"]=True
        self.app.state.update(owner="countdown",frames=(bytes(4992),),expires=10**12)
        self.app.handle_ha_artwork(self.payload)
        self.assertEqual(self.app.state["owner"],"countdown")
        self.assertEqual(self.app.ha_art_report.call_args.args,("saved",))
        self.assertEqual(len(store.gallery()["items"]),1)
    def test_invalid_request_does_not_save(self):
        self.app.handle_ha_artwork(dict(self.payload,timeout=1801))
        self.assertEqual(self.app.ha_art_report.call_args.args,("error",))
        self.assertEqual(store.gallery()["items"],[])
    def test_save_only_does_not_check_media_or_play(self):
        self.app.handle_ha_artwork(dict(self.payload,play=False))
        self.app.ha_music_allowed.assert_not_called()
        self.assertEqual(self.app.state["owner"],"idle")
        self.assertEqual(self.app.ha_art_report.call_args.args,("saved",))
    def test_missing_external_storage_fails_closed(self):
        with patch.object(store,"_ensure_storage",side_effect=OSError("not mounted")):
            self.app.handle_ha_artwork(self.payload)
        self.assertEqual(self.app.ha_art_report.call_args.args,("error",))
        self.assertIsNone(self.app.ha_art_report.call_args.kwargs["artwork_id"])
        self.app.ha_art_notify.assert_called_once()

    def test_music_session_starts_text_when_idle_and_releases_when_paused(self):
        import time
        track={"artist":"Artist","title":"Song","album":"Album","position":1,
               "duration":100,"anchor":time.monotonic(),"scroll_start":time.monotonic()}
        self.app.music_session.update(expires=time.monotonic()+120,track=None,error=None)
        self.addCleanup(self.app.music_session.update,expires=0.,track=None,error=None)
        with patch.object(self.app,"current_music_track",return_value=track),patch.object(self.app,"music_display_allowed",return_value=True):
            self.app.update_music_metadata()
        self.assertEqual(self.app.state["owner"],"ha_music")
        self.assertTrue(self.app.state["music_blank"])
        self.assertIs(self.app.music_session["track"],track)
        with patch.object(self.app,"current_music_track",return_value=None):
            self.app.update_music_metadata()
        self.assertEqual(self.app.state["owner"],"idle")
        self.assertIsNone(self.app.music_session["track"])

    def test_music_session_never_overrides_manual_frame(self):
        import time
        self.app.state.update(owner="manual",frames=(bytes(4992),),start=time.monotonic(),expires=time.monotonic()+30,loop=True)
        self.app.music_session.update(expires=time.monotonic()+120,track=None,error=None)
        self.addCleanup(self.app.music_session.update,expires=0.,track=None,error=None)
        with patch.object(self.app,"current_music_track",return_value={"title":"Song"}),patch.object(self.app,"music_display_allowed",return_value=True):
            self.app.update_music_metadata()
        self.assertEqual(self.app.state["owner"],"manual")

    def test_native_wifi_kef_source_used_before_idle_cast(self):
        def fake_record(entity):
            if entity == "media_player.justin_lounge_kef_lsx_ii_lt_2":
                return {"state":"playing","attributes":{"media_title":"Evil Death Roll","media_artist":"King Gizzard","media_album_name":"Nonagon Infinity","media_position":10,"media_duration":434}}
            return {"state":"idle","attributes":{"media_title":"Stale"}}
        with patch.object(self.app,"ha_record",side_effect=fake_record) as record:
            track=self.app.current_music_track()
        self.assertEqual(track["title"],"Evil Death Roll")
        self.assertEqual(track["album"],"Nonagon Infinity")
        record.assert_called_once_with("media_player.justin_lounge_kef_lsx_ii_lt_2")

    def test_vinyl_only_when_detector_confirms_playback(self):
        import time
        def fake_record(entity):
            if entity == "sensor.vinyl_guardian_vinyl_current_track":
                return {"state":"Song - Artist","attributes":{"title":"Song","artist":"Artist","album":"Album","start_timestamp":time.time()-30,"duration":180,"duration_known":True}}
            return {"state":"idle","attributes":{}}
        with patch.object(self.app,"ha_record",side_effect=fake_record),patch.object(self.app,"ha_state",side_effect=lambda e:"on" if "turntable_power" in e else "Playing"):
            track=self.app.current_music_track()
        self.assertEqual(track["title"],"Song")
        self.assertEqual(track["duration"],180)
        self.assertGreaterEqual(track["position"],29)
        with patch.object(self.app,"ha_record",side_effect=fake_record),patch.object(self.app,"ha_state",side_effect=lambda e:"on" if "turntable_power" in e else "Runout Groove"):
            self.assertIsNone(self.app.current_music_track())

    def test_matched_artwork_automatically_changes_and_keeps_original(self):
        import time
        def track(title):
            now=time.monotonic()
            return {"key":("id", "Artist",title,"Album"),"artist":"Artist","title":title,
                    "album":"Album","position":1,"duration":100,"anchor":now,"scroll_start":now}
        red=bytes([255,0,0])*1664
        blue=bytes([0,0,255])*1664
        def add(song,raw):
            return store.save({"name":song,"frames_zlib_base64":base64.b64encode(zlib.compress(raw)).decode(),
                               "mappings":[{"kind":"song","value":"Artist — "+song}]})
        first=add("First",red);second=add("Second",blue)
        self.app.music_session.update(expires=time.monotonic()+120,track=None,error=None,lookup_key=None,lookup_at=0.)
        self.addCleanup(self.app.music_session.update,expires=0.,track=None,error=None,lookup_key=None,lookup_at=0.)
        with patch.object(self.app,"music_display_allowed",return_value=True):
            for song,expected,raw in (("First",first["id"],red),("Second",second["id"],blue)):
                with patch.object(self.app,"current_music_track",return_value=track(song)):
                    self.app.update_music_metadata()
                self.assertEqual(self.app.state["music_match"],expected)
                self.assertEqual(self.app.snapshot(),raw)
            with patch.object(self.app,"current_music_track",return_value=track("Unmatched")):
                self.app.update_music_metadata()
            self.assertTrue(self.app.state["music_blank"])
        self.assertEqual(len(store.gallery()["items"]),2)

    def test_batch_create_only_and_idempotent(self):
        a=dict(self.payload,request_id="batch-0001",name="A")
        b=dict(self.payload,request_id="batch-0002",name="B")
        results=self.app.save_artwork_batch([a,b])
        self.assertTrue(all(r["ok"] for r in results))
        self.assertEqual(results,self.app.save_artwork_batch([a,b]))
        self.assertEqual(len(store.gallery()["items"]),2)
        with self.assertRaises(ValueError):
            self.app.save_artwork_batch([dict(a,id=results[0]["item"]["id"])])

    def test_cast_export_reuses_vinyl_sensor_shape(self):
        import time
        now=time.monotonic()
        track={"artist":"Artist","title":"Song","album":"Album","position":30,
               "duration":120,"anchor":now,"scroll_start":now}
        self.app.cast_cache.clear()
        with patch.object(self.app,"ha_request") as req:
            self.app.publish_cast_track(track)
        sent={call.args[0]:call.args[1] for call in req.call_args_list}
        attr=sent["/states/sensor.govee_music_cast_track"]["attributes"]
        self.assertEqual((attr["title"],attr["artist"],attr["album"]),("Song","Artist","Album"))
        self.assertEqual(sent["/states/sensor.govee_music_cast_status"]["state"],"Playing")
        self.assertIn("00:30 / 02:00",sent["/states/sensor.govee_music_cast_progress"]["state"])
        with patch.object(self.app,"ha_request") as req:
            self.app.publish_cast_track(None)
        sent={call.args[0]:call.args[1] for call in req.call_args_list}
        self.assertEqual(sent["/states/binary_sensor.govee_music_cast_power"]["state"],"off")
