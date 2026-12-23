import json
import math
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from starlette.requests import Request

from web import app as api

ml = api.ml
ls = api.listen_scores


class ListenScoreTest(unittest.TestCase):
    def setUp(self):
        self.root = root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.multiple(
            ml, DATA_DIR=root, MASTER=root / "master.json", RATINGS=root / "ratings.json",
            TAGS=root / "tags.json", GAINS=root / "gains.json", ASSETS_DIR=root / "assets",
            PLAYLISTS_DIR=root / "playlists", LOCK_PATH=root / ".locks" / "music.lock",
        ))
        self.enterContext(patch.object(api, "write_limiter", api.SlidingWindow(40, 60)))
        self.request = Request({"type": "http", "headers": [], "client": ("127.0.0.1", 5)})

    def seed(self, *ids):
        ml.save_master({"songs": [{"id": sid, "title": sid} for sid in ids]})

    def test_initial_migration_and_new_song(self):
        ratings = {f"s{i}": .2 * (1 + i // 20) for i in range(100)}
        path = ml.RATINGS
        path.write_text(json.dumps({"ratings": ratings}), encoding="utf-8")
        legacy = path.read_bytes()
        self.seed(*ratings, "unrated1", "unrated2", "unrated3")
        _, scores = ls.snapshot()
        original = ls._load()
        for sid, rating in ratings.items():
            self.assertLessEqual(rating, original[sid][0])
            self.assertLess(original[sid][0], rating + .1)
        self.assertEqual(sorted(scores[sid] for sid in scores if sid.startswith("unrated")),
                         [100 * i / 102 for i in (81, 82, 83)])
        self.assertEqual(len(set(scores.values())), 103)
        self.assertEqual(ls.snapshot()[1], scores)
        self.seed(*scores, "new")
        _, updated = ls.snapshot()
        self.assertAlmostEqual(updated["new"], 80, delta=.5)
        self.assertEqual({sid: ls._load()[sid] for sid in scores}, original)
        self.assertEqual(path.read_bytes(), legacy)

    def test_empty_singleton_and_all_unrated(self):
        self.assertEqual(ls.snapshot()[1], {})
        self.assertFalse(ls._path().exists())
        self.seed("a")
        self.assertEqual(ls.override("a", 0), {"a": 100})
        self.seed("a", "b", "c", "d", "e", "f")
        self.assertEqual(sorted(ls.snapshot()[1].values()), [0, 20, 40, 60, 80, 100])

    def test_override_moves_only_one_song_and_refreshes_playlist(self):
        self.seed(*"abcdef")
        ml.save_playlist("test", {"name": "test", "songs": ["a", "b", "missing"]})
        _, initial = ls.snapshot()
        original = ls._load()
        for requested, expected in [(0, 0), (100, 100), (49.99, 40), (50, 60), (80, 80)]:
            result = api.set_listen_score("a", api.ListenScoreInput(listen_score=requested), self.request)
            self.assertEqual(result["listen_score"], expected)
            self.assertEqual(result["listen_scores"], ls.snapshot()[1])
            positions = ls._load()
            self.assertEqual({sid: positions[sid] for sid in initial if sid != "a"},
                             {sid: original[sid] for sid in initial if sid != "a"})
        lib = {song["id"]: song for song in api.get_library()["songs"]}
        playlist = api.get_playlist("test")["songs"]
        for song in playlist[:2]:
            self.assertEqual(song, lib[song["id"]])
            self.assertNotIn("rating", song)
            self.assertNotIn("scores", song)
            self.assertNotIn("ties", song)
        self.assertEqual(playlist[2], {"id": "missing", "missing": True})
        self.assertEqual(ls.override("a", 80), result["listen_scores"])

    def test_override_handles_collapsed_gaps_and_float_limits(self):
        self.seed(*"abcde")
        lo = 1.0
        hi = math.nextafter(lo, 2.0)
        original = {"a": (-sys.float_info.max, ls.ZERO), "b": (lo, ls.ZERO),
                    "c": (hi, ls.ZERO), "d": (sys.float_info.max, ls.ZERO), "e": (2.0, ls.ZERO)}
        ls._save(original)
        self.assertEqual(ls.override("e", 50)["e"], 50)
        self.assertEqual(ls._load()["e"][0], lo)
        self.assertEqual(ls.override("a", 50)["a"], 50)
        self.assertEqual(ls.override("a", 100)["a"], 100)
        self.assertEqual(ls._load()["a"][0], sys.float_info.max)
        self.assertEqual(ls.override("b", 0)["b"], 0)
        self.assertEqual(len(set(ls._load().values())), 5)

    def test_tuning_rekey_and_removal(self):
        self.seed("a", "b")
        ls._save({"a": (0.0, ls.ZERO), "b": (1.0, ls.ZERO)})
        self.assertEqual(ls.adjust("a", 1), 100)
        self.assertEqual(ls._load()["b"], (1.0, ls.ZERO))
        update = api.update_song("a", api.SongPatch(youtube_url="https://youtu.be/abcdefghijk"), self.request)
        self.assertNotEqual(update["id"], "a")
        self.assertEqual(update["listen_score"], 100)
        self.assertNotIn("a", ls._load())
        api.remove_song(update["id"], self.request)
        self.assertEqual(ls.snapshot()[1], {"b": 100})
        self.assertEqual(ls._load(), {"b": (1.0, ls.ZERO)})

    def test_override_rejects_invalid_inputs_and_unknown_songs(self):
        self.seed("a")
        for value in (True, "80", None, -1, 101, math.nan, math.inf, 10**400):
            with self.subTest(value=value), self.assertRaises(HTTPException) as ctx:
                api.set_listen_score("a", api.ListenScoreInput(listen_score=value), self.request)
            self.assertEqual(ctx.exception.status_code, 422)
        with self.assertRaises(HTTPException) as ctx:
            api.set_listen_score("bad-id", api.ListenScoreInput(listen_score=75), self.request)
        self.assertEqual(ctx.exception.status_code, 404)


if __name__ == "__main__":
    unittest.main()
