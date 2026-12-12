import ast
import json
import threading
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runtime_presentation import current_track_presentation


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
    def test_success_and_failure_are_reported_to_retry_queue(self):
        from unittest.mock import Mock
        path = ROOT / "integrations.py"
        messages = []
        report = {"source": "vinyl", "artist": "Artist", "title": "Title", "timestamp": 1234}
        submit = Mock(return_value=report)
        alerts = Mock()
        reporter = Mock()
        class AuthError(ValueError):
            pass
        env = dict(LB_TOKEN="test-token", source_reporter=reporter,
                   submit_listenbrainz=submit, lb_alerts=alerts,
                   ListenBrainzAuthError=AuthError, log=messages.append)
        attempt = load_function(path, "scrobble_to_lastfm", env)
        self.assertTrue(attempt("Artist", "Title", 1234, "Album"))
        submit.assert_called_once_with("test-token", "Artist", "Title", 1234, "Album")
        reporter.enqueue.assert_called_once_with(report)
        alerts.success.assert_called_once()
        submit.side_effect = RuntimeError("offline")
        self.assertFalse(attempt("Artist", "Title", 1234, "Album"))
        alerts.failure.assert_called_once_with(immediate=False)
        self.assertTrue(any("submission failed" in message.lower() for message in messages))
        reporter.enqueue.assert_called_once_with(report)
        submit.side_effect = AuthError()
        self.assertFalse(attempt("Artist", "Title", 1234, "Album"))
        alerts.failure.assert_called_with(immediate=True)

    def test_unconfigured_listenbrainz_is_not_reported_as_success(self):
        path = ROOT / "integrations.py"
        env = {"LB_TOKEN": "", "lb_alerts": None, "log": lambda _message: None}
        attempt = load_function(path, "scrobble_to_lastfm", env)
        self.assertFalse(attempt("Artist", "Title", 1234, "Album"))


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


if __name__ == "__main__":
    unittest.main()
