import unittest
from datetime import datetime, timezone
from unittest.mock import patch
from ha_countdown import music_metadata, music_elapsed, render_music_overlay

class MusicOverlayTests(unittest.TestCase):
    def record(self, **overrides):
        attrs={"media_title":"A VERY LONG TITLE THAT MUST SCROLL",
               "media_artist":"THE ARTIST","media_album_name":"THE ALBUM",
               "media_content_id":"spotify:track:example","media_position":20,
               "media_duration":200,"media_position_updated_at":datetime.fromtimestamp(100,timezone.utc).isoformat()}
        attrs.update(overrides)
        return {"state":"playing","attributes":attrs}
    def test_clock_estimates_position_from_timestamp(self):
        track=music_metadata(self.record(),103,500)
        self.assertEqual(music_elapsed(track,502),25)
        self.assertEqual(music_elapsed(track,1000),200)
    def test_new_track_resets_scroll_but_not_every_poll(self):
        a=music_metadata(self.record(),103,500)
        b=music_metadata(self.record(),105,502,a)
        self.assertEqual(b["scroll_start"],500)
        c=music_metadata(self.record(media_title="Next song"),105,502,b)
        self.assertEqual(c["scroll_start"],502)
    def test_render_exact_pixel_size_and_scroll(self):
        track=music_metadata(self.record(),103,500)
        bg=bytes([100,50,150])*1664
        a=render_music_overlay(bg,track,500)
        b=render_music_overlay(bg,track,503)
        self.assertEqual(len(a),4992)
        self.assertNotEqual(a,b)
        # Progress bar uses its own row, not the artwork's colour.
        self.assertEqual(a[-3*52:-3*51],bytes([255,204,112]))
        self.assertEqual(a[-3:],bytes([35,38,48]))
        self.assertEqual(bg[:3],bytes([100,50,150]))
    def test_paused_and_missing_clock(self):
        self.assertIsNone(music_metadata({"state":"paused","attributes":{}},103,500))
        track=music_metadata(self.record(media_position=None,media_duration=None),103,500)
        self.assertIsNone(music_elapsed(track,502))
        self.assertEqual(len(render_music_overlay(bytes(4992),track,500)),4992)
    def test_unknown_timestamp_reanchors_only_on_position_change(self):
        a=music_metadata(self.record(media_position_updated_at=None),10,500)
        b=music_metadata(self.record(media_position_updated_at=None),12,502,a)
        self.assertEqual(music_elapsed(b,503),23)

