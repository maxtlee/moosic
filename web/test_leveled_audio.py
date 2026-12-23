"""Run with the web venv: python -m unittest web.test_leveled_audio."""

import asyncio
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from starlette.exceptions import HTTPException
from starlette.requests import Request

from web import app, leveled_audio


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg required")
class LeveledAudioTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.source = Path(directory) / "original.mp3"
        self.cache = Path(directory) / "cache"
        self.enterContext(patch.object(leveled_audio, "CACHE_DIR", self.cache))
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                        "sine=frequency=440:duration=2", str(self.source)], check=True)

    def mean_volume(self, path):
        result = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(path), "-af",
                                 "volumedetect", "-f", "null", "-"],
                                capture_output=True, text=True, check=True)
        return float(re.search(r"mean_volume: ([\d.-]+) dB", result.stderr)[1])

    def test_gain_cache_and_intact_source(self):
        original = self.source.read_bytes()
        quieter = leveled_audio.playback_copy(self.source, -6.0)
        louder = leveled_audio.playback_copy(self.source, 4.0)
        baseline = self.mean_volume(self.source)
        self.assertAlmostEqual(self.mean_volume(quieter) - baseline, -6, delta=0.5)
        self.assertAlmostEqual(self.mean_volume(louder) - baseline, 4, delta=0.5)
        with patch.object(leveled_audio.subprocess, "run", side_effect=AssertionError):
            self.assertEqual(leveled_audio.playback_copy(self.source, -6), quieter)
            self.assertEqual(leveled_audio.playback_copy(self.source, 0), self.source)
        self.assertEqual(self.source.read_bytes(), original)
        old_revision = leveled_audio.source_revision(self.source)
        self.source.touch()
        self.assertIsNone(leveled_audio.playback_copy(self.source, -6, revision=old_revision))
        self.assertNotEqual(leveled_audio.playback_copy(self.source, -6), quieter)

    def test_stream_returns_ranges_and_rejects_stale_version(self):
        revision = leveled_audio.source_revision(self.source)
        song = {"id": "test", "asset": self.source.name}
        with (patch.object(app.ml, "load_master", return_value={"songs": [song]}),
              patch.object(app.ml, "load_gains", return_value={"test": -6}),
              patch.object(app.ml, "ASSETS_DIR", self.source.parent)):
            self.assertEqual(app.stream("test").path, self.source)
            with self.assertRaises(HTTPException) as err:
                app.stream("test", leveled=True, rev=revision, gain="-5.00")
            self.assertEqual(err.exception.status_code, 409)
            response = app.stream("test", leveled=True, rev=revision, gain="-6.00")
        messages = []

        async def send(message):
            messages.append(message)

        request = Request({"type": "http", "method": "GET", "headers": [(b"range", b"bytes=0-63")]})
        asyncio.run(response(request.scope, request.receive, send))
        self.assertEqual(messages[0]["status"], 206)
        self.assertEqual(dict(messages[0]["headers"])[b"content-range"],
                         f"bytes 0-63/{response.path.stat().st_size}".encode())
        self.assertEqual(messages[1]["body"], response.path.read_bytes()[:64])

    def test_missing_encoder_does_not_cache_original_as_leveled(self):
        with patch.object(leveled_audio.shutil, "which", return_value=None):
            self.assertIsNone(leveled_audio.playback_copy(self.source, -6))
        self.assertFalse(self.cache.exists())
