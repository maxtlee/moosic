import fcntl
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from web import app as api

ml = api.ml


class BulkTagsTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.multiple(
            ml, DATA_DIR=root, MASTER=root / "master.json", TAGS=root / "tags.json",
            RATINGS=root / "ratings.json", GAINS=root / "gains.json",
            ASSETS_DIR=root / "assets", PLAYLISTS_DIR=root / "playlists",
            LOCK_PATH=root / ".locks" / "music.lock",
        ))
        self.enterContext(patch.object(api, "write_limiter", api.SlidingWindow(40, 60)))
        self.client = self.enterContext(TestClient(api.app))

    def seed_songs(self, *ids):
        ml.save_master({"version": 1, "songs": [{"id": sid, "title": sid} for sid in ids]})

    def bulk(self, tag, song_ids):
        return self.client.post("/api/tags/bulk", json={"tag": tag, "song_ids": song_ids})

    def test_bulk_add_is_additive_and_idempotent(self):
        with_tags, untagged, already, full, untouched, missing = (
            "yt:with_tags", "slug:untagged", "yt:already", "yt:full", "slug:untouched", "yt:missing",
        )
        self.seed_songs(with_tags, untagged, already, full, untouched)
        original = {
            with_tags: ["acoustic"],
            already: ["study mix", *[f"tag-{i}" for i in range(15)]],
            full: [f"tag-{i}" for i in range(16)],
            missing: ["study mix"],  # A stale entry is still missing from the library.
        }
        ml.TAGS.write_text(json.dumps({"version": 1, "updated": "old", "tags": original}),
                           encoding="utf-8")
        selection = [with_tags, untagged, already, full, missing] * 2
        save_tags = ml.save_tags

        def save_while_locked(tags):
            with ml.LOCK_PATH.open("r+") as lock:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            save_tags(tags)

        with patch.object(ml, "save_tags", side_effect=save_while_locked) as save:
            response = self.bulk("  ＃  Ｓｔｕｄｙ\t MIX  ", selection)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json(), {
                "updated": 2, "already_tagged": 1, "missing": 1, "at_limit": 1,
            })
            save.assert_called_once()
            response = self.bulk("study mix", selection)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json(), {
                "updated": 0, "already_tagged": 3, "missing": 1, "at_limit": 1,
            })
            save.assert_called_once()

        raw = json.loads(ml.TAGS.read_text(encoding="utf-8"))
        self.assertEqual(raw["version"], 1)
        self.assertNotEqual(raw["updated"], "old")
        self.assertEqual(raw["tags"], {**original, with_tags: ["acoustic", "study mix"],
                                       untagged: ["study mix"]})
        library = self.client.get("/api/library").json()["songs"]
        self.assertEqual({s["id"]: s["tags"] for s in library}, {
            sid: raw["tags"].get(sid, []) for sid in (with_tags, untagged, already, full, untouched)
        })

    def test_validation_rejects_whole_request_without_writing(self):
        sid = "slug:one"
        self.seed_songs(sid)
        for tag, ids, status in [
            (" #   # ", [sid], 400),
            ("study", [sid, ""], 400),
            ("study", [sid, "../other"], 400),
            ("study", [sid, "yt:other\n"], 400),
            ("study", [sid, "x" * 513], 400),
            ("study", [sid, 123], 422),
            ("study", sid, 422),
            (None, [sid], 422),
            ("study", [sid] * (api.MAX_MASTER_SONGS + 1), 422),
        ]:
            with self.subTest(tag=tag, status=status):
                self.assertEqual(self.bulk(tag, ids).status_code, status)
                self.assertFalse(ml.TAGS.exists())

    def test_accepts_maximum_batch_and_repeated_hashes(self):
        sid = "slug:"
        self.seed_songs(sid)
        ids = [sid, *[f"yt:missing_{i}" for i in range(api.MAX_MASTER_SONGS - 1)]]
        response = self.bulk("# # Study", ids)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {
            "updated": 1, "already_tagged": 0, "missing": 4999, "at_limit": 0,
        })
        response = self.bulk("# # Study", [sid])
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {
            "updated": 0, "already_tagged": 1, "missing": 0, "at_limit": 0,
        })

    def test_tags_compatible_with_song_playlist_and_tag_routes(self):
        self.seed_songs("yt:other_song")
        response = self.client.post("/api/songs", json={"title": "One", "genre": "Pop"})
        self.assertEqual(response.status_code, 200)
        sid = response.json()["id"]
        self.assertEqual(response.json()["tags"], [])
        ml.save_playlist("mix", {"name": "Mix", "songs": [sid]})
        self.assertEqual(self.bulk("old tag", [sid]).json()["updated"], 1)

        response = self.client.put(f"/api/tags/{sid}", json={"tags": [" #Mood ", "ｍｏｏｄ", "Indie"]})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"id": sid, "tags": ["mood", "indie"]})
        self.assertEqual(self.bulk("mood", ["yt:other_song"]).status_code, 200)

        response = self.client.patch(f"/api/songs/{sid}", json={"youtube_url": "https://youtu.be/new_match01"})
        self.assertEqual(response.status_code, 200)
        new_id = response.json()["id"]
        self.assertNotEqual(new_id, sid)
        self.assertEqual(response.json()["tags"], ["mood", "indie"])
        self.assertNotIn(sid, ml.load_tags())
        song, = self.client.get("/api/playlists/mix").json()["songs"]
        self.assertEqual((song["id"], song["tags"]), (new_id, ["mood", "indie"]))

        response = self.client.delete("/api/tags/%23MOOD")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"tag": "mood", "songs": 2})
        self.assertEqual(ml.load_tags(), {new_id: ["indie"]})
        self.assertEqual(self.client.delete(f"/api/songs/{new_id}").status_code, 200)
        self.assertEqual(ml.load_tags(), {})

    def test_conflict_and_delete_tag_with_slash(self):
        sid = "yt:song"
        self.seed_songs(sid)
        self.assertEqual(self.bulk("r&b/soul", [sid]).status_code, 200)
        stale = self.client.put(f"/api/tags/{sid}", json={"tags": ["new"], "expected_tags": []})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(ml.load_tags(), {sid: ["r&b/soul"]})
        deleted = self.client.delete("/api/tags", params={"tag": "r&b/soul"})
        self.assertEqual(deleted.status_code, 200)
        self.assertEqual(deleted.json(), {"tag": "r&b/soul", "songs": 1})


if __name__ == "__main__":
    unittest.main()
