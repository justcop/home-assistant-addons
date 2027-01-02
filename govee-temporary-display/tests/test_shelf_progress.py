import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import shelf_progress as p


class TestShelf(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for obj, key, path in [(p,"PLAN",root/"plan"), (p,"CACHE",root/"cache"),
                               (p.store,"MANIFEST",root/"manifest"), (p.store,"IMAGES",root)]:
            proxy = patch.object(obj, key, path)
            proxy.start()
            self.addCleanup(proxy.stop)
        p.store.MANIFEST.touch()
        self.album = dict(id="one", title="First", artist="Band", tracks=["Track"])
        self.item = dict(id="art_one", animation=True,
                         mappings=[dict(kind="song",value="Band — Track - Remastered 2009")])

    def test_interrupted_and_repeat(self):
        request = dict(batch="first", total=1, offset=0, albums=[self.album])
        self.assertTrue(p.install(request)["saved"])
        request.update(batch="second", total=2, previous="first")
        self.assertFalse(p.install(request)["saved"])
        self.assertEqual(p.read(p.PLAN, {})["batch"], "first")
        request.update(offset=1, albums=[dict(self.album, id="two", tracks=[])])
        self.assertTrue(p.install(request)["saved"])
        self.assertTrue(p.install(request)["saved"])
        with self.assertRaises(ValueError):
            p.install(dict(request, batch="stale", offset=0))

    def test_verification(self):
        path = p.store.IMAGES / "art_one.gif"
        plan = dict(albums=p.validate([self.album,dict(self.album,id="two",tracks=[])]),
                    batch="first", imported=1)
        def check(cache):
            return p.snapshot(plan, [self.item], cache)
        self.assertEqual(check({})[0]["failed"], 1)
        frames=[Image.new("RGB",(52,32),color) for color in ("red","blue")]
        frames[0].save(path,save_all=True,append_images=frames[1:],duration=12000,loop=0)
        report,pending=check({})
        self.assertEqual((report["installed"],report["complete"]), (1,0))
        self.assertEqual(p.inspect_gif(path),24000)
        cache={"art_one":[pending["art_one"],24000]}
        self.assertEqual(check(cache)[0]["full_albums"],1)
        path.write_bytes(b"broken")
        self.assertEqual(check(cache)[0]["checking"],1)
        path.unlink()
        self.assertEqual(check(cache)[0]["complete"],0)
        self.assertEqual(p.snapshot(plan,[],{})[0]["missing"],1)

    def test_equivalent_editions_and_exact_priority(self):
        index=p.music_index([self.item])
        self.assertIsNone(p.lookup(index, "Other", "Track"))
        self.assertEqual(p.lookup(index, "Band", "Track"),"art_one")
        other=dict(self.item,id="art_two",mappings=[dict(kind="song",value="Band — Track (Remastered)")])
        index=p.music_index([self.item,other])
        self.assertEqual(p.lookup(index, "Band", "Track"), "art_one")
        for variant in ("Track - Remastered 2022", "Track [2022 Remaster]", "Track (2022 Mix)",
                        "Track - 2004 Remastered Edition", "Track - Stereo Mix", "Track 2022 Remasterz",
                        "Track - 2011 Remastered Version", "Track (Mono) - Remastered 2009"):
            self.assertEqual(p.lookup(index, "Band", variant), "art_one", variant)
        for variant in ("Track - Live", "Track (demo)", "Track - Acoustic", "Track (2022 Remix)",
                        "Track, Part 2", "Track 2022", "Track - Reprise"):
            self.assertIsNone(p.lookup(index, "Band", variant), variant)
        self.assertEqual(p.lookup(index, "Band", "Track (Remastered)"),"art_two")

    def test_drive_alert_and_recovery(self):
        p.install(dict(batch="test",total=1,offset=0,albums=[self.album]))
        notices=[]
        states = [False,False,False,False,True]
        class StopTest(BaseException):
            pass
        def wait(delay):
            states.pop(0)
            if not states:
                raise StopTest()
        with patch.object(p.WAKE, "wait", wait), patch.object(p.store,"_mounted",side_effect=lambda:states[0]), \
             patch.object(p.store,"gallery",return_value={"read_only":False,"items":[]}):
            with self.assertRaises(StopTest):
                p.audit(notices.append)
        self.assertEqual(len(notices),2)
        self.assertIsNone(notices[-1])
        self.assertEqual(p.report()["missing"],1)

    def test_one_missing_design_across_discs(self):
        plan=dict(albums=p.validate([dict(self.album,tracks=["Track", "Track (2022 Mix)"]),
                                     dict(self.album,id="two",tracks=["Track - 2022 Remaster"])]),
                  batch="first",imported=1)
        report,_=p.snapshot(plan,[],{})
        self.assertEqual((report["missing"],report["needed"]),(3,1))
        self.assertEqual(report["rows"][1]["shared"],["Track - 2022 Remaster"])
        self.assertFalse(report["rows"][1]["complete"])
        self.assertEqual(p.song_key("Band","When I’m Sixty‐Four"),p.song_key("Band","When I'm Sixty-Four"))
        self.assertNotEqual(p.song_key("Band","Revolution 9"),p.song_key("Band","Revolution 1"))
