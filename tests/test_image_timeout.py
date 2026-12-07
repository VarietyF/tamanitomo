"""How long one photo may take (issue #5): automatic, chosen, or from the environment."""

import dataclasses
import io
import json
import os
import pathlib
import subprocess
import tempfile
import time
import unittest
from unittest import mock

import companion_config as cc
import companion_media as media


class ImageTimeoutTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = pathlib.Path(self.tmp.name)
        self.c = cc.Companion(
            agent="Nova",
            human="Robin",
            hermes_root=root / "home",
            vault=root / "vault",
            timezone="UTC",
        )
        self.c.home.mkdir(parents=True)
        patcher = mock.patch.dict(os.environ)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("COMPANION_IMAGE_TIMEOUT", None)

    def image_server(self, url):
        (self.c.home / "config.yaml").write_text(
            "image_gen:\n  provider: openai\n  openai:\n"
            f"    base_url: {url}\n    model: some-model\n",
            encoding="utf-8",
        )

    def test_a_hosted_service_keeps_ten_minutes(self):
        self.assertEqual(media.image_timeout(self.c), 600)
        self.image_server("https://api.example.com/v1")
        self.assertEqual(media.image_timeout(self.c), 600)

    def test_an_image_server_on_your_own_network_gets_thirty_minutes(self):
        for url in (
            "http://127.0.0.1:7860/v1",
            "http://localhost:8080",
            "http://[::1]:8080/v1",
            "http://192.168.1.50:8080/v1",
            "http://10.0.0.4/v1",
            "http://100.101.102.103:7860",
            "http://gpu-box:8080/v1",
            "http://render.local:8080",
            "https://gpu.tail1234.ts.net/v1",
        ):
            with self.subTest(url=url):
                self.image_server(url)
                self.assertEqual(media.image_timeout(self.c), 1800)

    def test_a_public_address_is_not_mistaken_for_a_local_one(self):
        for url in ("http://[2001:4860:4860::8888]/v1", "http://8.8.8.8/v1"):
            with self.subTest(url=url):
                self.image_server(url)
                self.assertEqual(media.image_timeout(self.c), 600)

    def test_comfyui_keeps_its_ten_minutes_unless_a_time_is_chosen(self):
        self.image_server("http://192.168.1.50:8080/v1")
        self.assertEqual(media.image_timeout(self.c, comfyui=True), 600)
        chosen = dataclasses.replace(self.c, image_timeout_seconds=1200)
        self.assertEqual(media.image_timeout(chosen, comfyui=True), 1200)

    def test_a_chosen_time_wins_over_automatic(self):
        self.image_server("http://192.168.1.50:8080/v1")
        chosen = dataclasses.replace(self.c, image_timeout_seconds=300)
        self.assertEqual(media.image_timeout(chosen), 300)

    def test_the_environment_wins_and_is_kept_in_range(self):
        chosen = dataclasses.replace(self.c, image_timeout_seconds=300)
        for raw, expected in (("900", 900), ("10", 60), ("99999", 7200)):
            with self.subTest(raw=raw):
                os.environ["COMPANION_IMAGE_TIMEOUT"] = raw
                self.assertEqual(media.image_timeout(chosen), expected)
        os.environ["COMPANION_IMAGE_TIMEOUT"] = "soon"
        self.assertEqual(media.image_timeout(chosen), 300)

    def test_only_automatic_or_a_sane_range_can_be_saved(self):
        for good in (0, 60, 1800, 7200):
            dataclasses.replace(self.c, image_timeout_seconds=good)
        for bad in (30, 7201, -1, "600", 600.0):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                dataclasses.replace(self.c, image_timeout_seconds=bad)

    def test_the_bridge_waits_as_long_and_tells_the_provider(self):
        self.image_server("http://192.168.1.50:8080/v1")
        python = pathlib.Path(self.tmp.name) / "python"
        python.write_text("", encoding="utf-8")
        seen = {}

        def run(args, **kwargs):
            seen.update(kwargs)
            return subprocess.CompletedProcess(
                args, 0, 'COMPANION_IMAGE={"ok": 1}\n', ""
            )

        with (
            mock.patch.object(media.cp, "venv_executable", return_value=python),
            mock.patch("companion_gateway._env_values", return_value={}),
            mock.patch("subprocess.run", side_effect=run),
        ):
            self.assertEqual(media.hermes_bridge(self.c, "generate", {}), {"ok": 1})
            self.assertEqual(seen["timeout"], 1800)
            self.assertEqual(seen["env"]["COMPANION_IMAGE_TIMEOUT"], "1800")
            media.hermes_bridge(self.c, "catalog")
            self.assertEqual(seen["timeout"], 30)


class ReconcileTests(unittest.TestCase):
    """A render whose client died can still be fetched from its prompt_id."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = pathlib.Path(self.tmp.name)
        self.c = cc.Companion(
            agent="Nova",
            human="Robin",
            hermes_root=root / "home",
            vault=root / "vault",
        )
        self.c.home.mkdir(parents=True)
        patcher = mock.patch.dict(os.environ)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("COMPANION_IMAGE_TIMEOUT", None)

    def record(self, prompt_id="pid-1"):
        media._record_pending(
            self.c,
            "http://127.0.0.1:8188",
            prompt_id,
            {"id": "preset", "name": "Preset"},
            {
                "seed": 42,
                "intimate": False,
                "prompt": "a saved scene",
                "prompts": {"structured": "a saved scene", "tags": "a saved scene"},
                "parts": {"scene": "a saved scene"},
            },
            "creation",
            False,
        )

    def completed_history(self):
        return {
            "pid-1": {
                "outputs": {
                    "9": {"images": [{"type": "output", "filename": "a.png"}]}
                }
            }
        }

    def test_a_completed_pending_render_is_fetched_and_cleared(self):
        self.record()
        raw = io.BytesIO()
        from PIL import Image

        Image.new("RGB", (2, 2)).save(raw, format="PNG")
        with (
            mock.patch.object(media, "request_json", return_value=self.completed_history()),
            mock.patch.object(
                media.urllib.request,
                "urlopen",
                return_value=io.BytesIO(raw.getvalue()),
            ),
            mock.patch(
                "companion_media_review.preferences",
                return_value={"review_before_delivery": False},
            ),
            mock.patch(
                "companion_media_review.metadata",
                return_value={"rating": "unknown"},
            ),
            mock.patch("companion_media_review.should_blur", return_value=False),
        ):
            result = media.reconcile_pending(self.c)
        self.assertEqual(result["status"], "generated")
        self.assertTrue(result["reconciled"])
        self.assertEqual(result["prompt"], "a saved scene")
        self.assertEqual(result["seed"], 42)
        path = pathlib.Path(result["path"])
        self.assertTrue(path.is_file())
        metadata = json.loads(path.with_suffix(".json").read_text())
        self.assertEqual(metadata["prompt"], "a saved scene")
        self.assertEqual(metadata["reconciled_prompt_id"], "pid-1")
        self.assertFalse(media._pending_path(self.c).exists())

    def test_a_render_still_in_flight_stays_pending(self):
        self.record()
        with mock.patch.object(media, "request_json", return_value={}):
            result = media.reconcile_pending(self.c)
        self.assertEqual(result["status"], "still_queued")
        self.assertTrue(media._pending_path(self.c).is_file())

    def test_a_failed_render_is_cleared_and_reported(self):
        self.record()
        history = {"pid-1": {"status": {"status_str": "error"}}}
        with mock.patch.object(media, "request_json", return_value=history):
            result = media.reconcile_pending(self.c)
        self.assertEqual(result["status"], "failed")
        self.assertFalse(media._pending_path(self.c).exists())

    def test_a_stale_record_is_left_for_an_explicit_reconcile(self):
        self.record()
        path = media._pending_path(self.c)
        record = json.loads(path.read_text())
        record["recorded_at"] = time.time() - 7200
        path.write_text(json.dumps(record))
        with mock.patch.object(media, "request_json", return_value={}) as poll:
            result = media.reconcile_pending(self.c, max_age_seconds=1800)
        self.assertEqual(result["status"], "stale_pending")
        self.assertTrue(path.is_file())
        poll.assert_not_called()

    def test_no_record_means_nothing_to_reconcile(self):
        self.assertEqual(
            media.reconcile_pending(self.c), {"status": "nothing_pending"}
        )


if __name__ == "__main__":
    unittest.main()
