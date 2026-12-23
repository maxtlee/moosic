import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import auto_commit as ac
import musiclib as ml


class AutoCommitTest(unittest.TestCase):
    def setUp(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.remote = tmp / "remote"
        self.repo = tmp / "data"
        self.enterContext(patch.multiple(ml, DATA_DIR=self.repo, MASTER=self.repo / "master.json",
                                        LOCK_PATH=self.repo / ".locks/music.lock"))
        self.enterContext(patch.dict(ac.os.environ, MOOSIC_AUTOCOMMIT="1"))
        self.now = 10_000
        self.enterContext(patch.object(ac.time, "time", side_effect=lambda: self.now))
        self.git("init", "-q", "--bare", "-b", "main", str(self.remote), cwd=tmp)
        self.git("clone", "-q", str(self.remote), str(self.repo), cwd=tmp)
        self.git("config", "user.name", "Moosic Test")
        self.git("config", "user.email", "moosic@example.invalid")
        (self.repo / "master.json").write_text('{"songs": []}\n')
        (self.repo / "playlists").mkdir()
        (self.repo / "playlists/old.json").write_text('{}\n')
        (self.repo / ".gitignore").write_text('.locks/\n')
        self.git("add", "-A")
        self.git("commit", "-qm", "Initialize tests")
        self.git("push", "-qu", "origin", "main")

    def git(self, *args, cwd=None):
        return subprocess.run(["git", *args], cwd=cwd or self.repo, check=True,
                              capture_output=True, text=True).stdout.strip()

    def edit(self, name, value):
        (self.repo / name).write_text(json.dumps(value))

    def observe_and_wait(self):
        self.assertEqual(ac.run(), "waiting for idle window")
        self.now += ac.IDLE_SECONDS

    def test_late_edit_resets_idle_and_only_allowlisted_data_is_committed(self):
        start = self.git("rev-parse", "HEAD")
        self.edit("master.json", {"songs": [{"title": "one"}]})
        self.observe_and_wait()
        self.now -= 1
        self.edit("master.json", {"songs": [{"title": "two"}]})
        (self.repo / "playlists/old.json").unlink()
        self.edit("playlists/new.json", {"name": "new"})
        self.edit("private.json", {"not": "library data"})
        self.assertEqual(ac.run(), "waiting for idle window")
        self.assertEqual(ac.status()["eligible_at"], self.now + ac.IDLE_SECONDS)
        self.now += 1
        self.assertEqual(ac.run(), "waiting for idle window")
        self.assertEqual(self.git("rev-parse", "HEAD"), start)
        self.now += ac.IDLE_SECONDS - 1
        self.assertEqual(ac.run(), "checkpoint pushed")
        self.assertEqual(set(self.git("diff", "--name-only", start, "HEAD").splitlines()),
                         {"master.json", "playlists/new.json", "playlists/old.json"})
        self.assertIn("?? private.json", self.git("status", "--short"))
        self.assertIsNone(ac.status()["eligible_at"])

    def test_staged_unrelated_work_blocks_checkpoint(self):
        self.edit("listen_scores.json", {"scores": {}})
        self.observe_and_wait()
        self.edit("other.json", {})
        self.git("add", "other.json")
        self.assertEqual(ac.run(), "blocked")
        self.assertIn("staged changes", ac.status()["last_error"])
        self.assertEqual(self.git("diff", "--cached", "--name-only"), "other.json")
        self.git("reset", "-q", "HEAD", "other.json")
        self.assertEqual(ac.run(), "checkpoint pushed")

    def test_failed_push_retries_exact_checkpoint(self):
        self.edit("tags.json", {"tags": {}})
        self.observe_and_wait()
        real_git = ml._git

        def fail_push(*args, **kwargs):
            if args[0] == "push":
                raise subprocess.CalledProcessError(1, args)
            return real_git(*args, **kwargs)

        with patch.object(ml, "_git", side_effect=fail_push):
            self.assertEqual(ac.run(), "push failed")
        checkpoint = self.git("rev-parse", "HEAD")
        self.assertTrue(ac.status()["push_pending"])
        self.edit("tags.json", {"tags": {"song": ["retry"]}})
        self.assertEqual(ac.run(), "checkpoint pushed")
        self.assertEqual(self.git("rev-parse", "HEAD"), checkpoint)
        self.assertEqual(self.git("rev-parse", "origin/main"), checkpoint)
        self.assertFalse(ac.status()["push_pending"])
        self.assertIn("tags.json", self.git("diff", "--name-only"))

    def test_does_not_push_manual_unpublished_commits(self):
        self.edit("listen_scores.json", {"scores": {}})
        self.observe_and_wait()
        self.edit("other.json", {})
        self.git("add", "other.json")
        self.git("commit", "-qm", "Manual unpublished commit")
        self.assertEqual(ac.run(), "blocked")
        self.assertNotEqual(self.git("rev-parse", "HEAD"), self.git("rev-parse", "origin/main"))
        self.assertIn("listen_scores.json", self.git("status", "--short"))

    def test_remote_advance_is_not_overwritten(self):
        self.edit("tags.json", {"tags": {}})
        self.observe_and_wait()
        clone = self.repo.with_name("other-writer")
        self.git("clone", "-q", str(self.remote), str(clone), cwd=self.repo.parent)
        (clone / "remote.json").write_text("{}")
        self.git("add", "remote.json", cwd=clone)
        self.git("-c", "user.name=Other", "-c", "user.email=other@example.invalid",
                 "commit", "-qm", "Remote change", cwd=clone)
        remote_commit = self.git("rev-parse", "HEAD", cwd=clone)
        self.git("push", "-q", cwd=clone)
        self.assertEqual(ac.run(), "push failed")
        local_commit = self.git("rev-parse", "HEAD")
        self.assertEqual(ac.run(), "push failed")
        self.assertEqual(self.git("rev-parse", "HEAD"), local_commit)
        self.assertEqual(self.git("rev-parse", "refs/heads/main", cwd=self.remote), remote_commit)

    def test_dry_run_does_not_write_state(self):
        self.edit("tags.json", {"tags": {}})
        with patch.object(sys, "argv", ["auto_commit.py"]), patch("builtins.print"):
            self.assertEqual(ac.main(), 0)
        self.assertFalse(ac.state_path().exists())


if __name__ == "__main__":
    unittest.main()
