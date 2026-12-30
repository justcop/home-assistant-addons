import ast
import json
import threading
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runtime_presentation import current_track_presentation
from track_reasoning import identity_key


ROOT = Path(__file__).resolve().parents[1]


def load_function(path, name, env):
    tree = ast.parse(path.read_text())
    node = next(
        item for item in tree.body
        if isinstance(item, ast.FunctionDef) and item.name == name
    )
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(path), "exec"), env)
    return env[name]


class ListenBrainzAttemptTests(unittest.TestCase):
    def test_queue_keeps_failed_and_missing_tokens_and_never_resends_for_attribution(self):
        from unittest.mock import Mock
        submit = Mock(side_effect=[OSError("offline"), {"source": "vinyl"}])
        reporter = Mock()
        reporter.enqueue.side_effect = OSError("disk")
        env = dict(LB_TOKEN="", lb_alerts=Mock(), log=Mock(), source_reporter=reporter,
                   submit_listenbrainz=submit, ListenBrainzAuthError=ValueError)
        attempt = load_function(ROOT / "integrations.py", "send_listen", env)
        self.assertFalse(attempt("Artist", "Title", 1234))
        submit.assert_not_called()
        env["LB_TOKEN"] = "test"
        self.assertFalse(attempt("Artist", "Title", 1234))
        self.assertTrue(attempt("Artist", "Title", 1234.9))
        submit.assert_called_with("test", "Artist", "Title", 1234, None)
        reporter.enqueue.assert_called_once()


class RuntimeStatusTests(unittest.TestCase):
    def test_internal_status_advances_while_mqtt_is_offline(self):
        path = ROOT / "vinyl_guardian.py"

        class MQTT:
            def is_connected(self):
                return False
            def publish(self, *args, **kwargs):
                raise AssertionError("offline state must not publish")

        env = {
            "current_display_status": "Powered Off",
            "current_engine_status": "Off",
            "CALIBRATION_MODE": False,
            "mqtt_client": MQTT(),
        }
        change = load_function(path, "change_3_tier_status", env)
        previous, changed = change("Playing", "Tracking")
        self.assertEqual(previous, "Powered Off")
        self.assertTrue(changed)
        self.assertEqual(env["current_display_status"], "Playing")
        self.assertEqual(env["current_engine_status"], "Tracking")


class RunoutSuppressionIntegrationTests(unittest.TestCase):
    def test_verified_publish_is_the_only_path_that_clears_post_runout_latch(self):
        path = ROOT / "vinyl_guardian.py"

        class MQTT:
            def __init__(self):
                self.messages = []
            def is_connected(self):
                return True
            def publish(self, topic, value, **kwargs):
                self.messages.append((topic, value))

        mqtt = MQTT()
        env = {
            "state_lock": threading.Lock(),
            "track_display_suppressed": True,
            "current_track": {"title": "A", "artist": "Artist"}, "identity_key": identity_key,
            "current_display_status": "Playing",
            "app_state": "SLEEPING",
            "mqtt_client": mqtt,
            "current_track_presentation": current_track_presentation,
            "json": json,
        }
        publish_track = load_function(path, "_publish_track", env)
        track = {"title": "A", "artist": "Artist"}

        publish_track(track)
        self.assertTrue(env["track_display_suppressed"])
        self.assertEqual(mqtt.messages[-2][1], "Not Playing")

        publish_track(track, verified=True)
        self.assertFalse(env["track_display_suppressed"])
        self.assertEqual(mqtt.messages[-2][1], "A - Artist")
        count = len(mqtt.messages)
        publish_track({"title": "Stale", "artist": "Artist"}, verified=True)
        self.assertEqual(count, len(mqtt.messages))


if __name__ == "__main__":
    unittest.main()


class ShutdownTests(unittest.TestCase):
    def test_repeat_signal_during_log_cannot_interrupt_or_repeat_cleanup(self):
        from unittest.mock import Mock
        mqtt = Mock()
        mqtt.is_connected.return_value = False
        counter, queue = Mock(), Mock()
        env = dict(shutdown_started=False, stylus_usage=counter, scrobble_dispatcher=queue,
                   inp=None, dataset_collector=None, experiment_harness=None,
                   mqtt_client=mqtt, sys=sys)
        handler = load_function(ROOT / "vinyl_guardian.py", "signal_handler", env)
        def interrupted_log(message):
            handler(15, None)
            raise RuntimeError("reentrant call inside stdout")
        env["log"] = interrupted_log
        with self.assertRaises(SystemExit):
            handler(15, None)
        counter.flush.assert_called_once()
        queue.close.assert_called_once()
        mqtt.disconnect.assert_called_once()
