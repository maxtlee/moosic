#!/usr/bin/env python3
"""One-shot, idle-only Git checkpoint of the Moosic data repo."""
from __future__ import annotations

import argparse
import json
import os
import stat
import subprocess
import time
import uuid
from pathlib import Path

import musiclib as ml

IDLE_SECONDS = 30 * 60
SUBJECT = "moosic: checkpoint idle library edits"
FILES = ("master.json", "listen_scores.json", "gains.json", "tags.json",
         "bad_links.json", "suggestions.json")
PATHS = (*[f":(top,literal){name}" for name in FILES], ":(top,glob)playlists/*.json")


def enabled() -> bool:
    return os.environ.get("MOOSIC_AUTOCOMMIT", "").lower() in {"1", "true", "yes", "on"}


def state_path() -> Path:
    return ml.LOCK_PATH.with_name("auto-commit.json")


def read_state() -> dict:
    try:
        state = json.loads(state_path().read_text(encoding="utf-8"))
        if not isinstance(state, dict):
            raise ValueError("Invalid auto-commit state")
        return state
    except FileNotFoundError:
        return {}


def status() -> dict:
    try:
        state = read_state() if enabled() else {}
        return {"enabled": enabled(), "eligible_at": state.get("eligible_at"),
                "last_error": state.get("last_error"), "push_pending": bool(state.get("pending"))}
    except (OSError, ValueError):
        return {"enabled": enabled(), "eligible_at": None,
                "last_error": "Auto-commit state could not be read.", "push_pending": False}


def _save(state: dict, error: str | None = None) -> None:
    state["last_error"] = error
    ml._write_json(state_path(), state)


def _dirty_paths() -> dict:
    """Snapshot changed allowlisted paths, including new files and deletions.

    File metadata changes when CLI tools replace or edit a file, even if its
    porcelain status stays the same. A newly observed snapshot starts a *full*
    idle window; this also handles deletions (which have no file timestamp).
    """
    dirty = ml._git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all",
                    "--", *PATHS).stdout
    out = {}
    for row in dirty.split("\0"):
        if not row:
            continue
        path = row[3:]
        if path not in FILES and not (path.startswith("playlists/") and
                                      ml.SAFE_SLUG.fullmatch(Path(path).stem)):
            continue
        try:
            s = (ml.DATA_DIR / path).lstat()
        except FileNotFoundError:
            out[path] = [row[:2], None]
        else:
            if stat.S_ISREG(s.st_mode) and not (path.startswith("playlists/") and
                                               (ml.DATA_DIR / "playlists").is_symlink()):
                out[path] = [row[:2], s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns]
    return out


def _git_state() -> tuple[str, str, str, str, str]:
    branch = ml._git("symbolic-ref", "HEAD").stdout.strip()
    head = ml._git("rev-parse", "HEAD").stdout.strip()
    upstream = ml._git("rev-parse", "@{upstream}").stdout.strip()
    remote, ref = ml._git("for-each-ref", "--format=%(upstream:remotename)%09%(upstream:remoteref)",
                         branch).stdout.strip().split("\t", 1)
    if remote == "." or not ref.startswith("refs/heads/"):
        raise ValueError("A remote branch upstream is required.")
    return branch, head, upstream, remote, ref


def _own_commit(intent: dict, head: str) -> bool:
    info = ml._git("show", "-s", "--format=%P%n%s%n%b", head).stdout.splitlines()
    if info[:3] != [intent["base"], SUBJECT, intent["marker"]]:
        return False
    paths = ml._git("diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z",
                    head).stdout.rstrip("\0").split("\0")
    return set(paths) <= set(intent["paths"])


def run() -> str:
    """Observe or checkpoint once. Call only with explicit execution enabled."""
    if Path(ml._git("rev-parse", "--show-toplevel").stdout.strip()).resolve() != ml.DATA_DIR.resolve():
        raise ValueError("MOOSIC_DATA must be the root of its own Git repository.")
    with ml.git_lock():
        with ml.flock():
            previous = read_state()
            state = dict(previous)
            now = time.time()
            snapshot = _dirty_paths()
            if snapshot != state.get("snapshot", {}) or (snapshot and now < state.get("observed_at", now)):
                state.update(snapshot=snapshot, observed_at=now,
                             eligible_at=now + IDLE_SECONDS if snapshot else None)
            pending = state.get("pending")
            if not pending and (not snapshot or now < state["eligible_at"]):
                if state != previous:
                    _save(state)
                return "waiting for idle window" if snapshot else "no eligible changes"

            try:
                branch, head, upstream, remote, ref = _git_state()
            except (subprocess.SubprocessError, ValueError):
                _save(state, "Auto-commit requires a checked-out branch with an upstream.")
                return "blocked"
            if pending:
                if [branch, remote, ref] != pending["target"]:
                    _save(state, "The data repo branch or upstream changed; push needs manual review.")
                    return "blocked"
                if head == pending["base"]:  # interrupted before Git committed
                    staged = ml._git("diff", "--cached", "--name-only", "-z").stdout.rstrip("\0")
                    if staged:
                        _save(state, "A checkpoint was interrupted with staged changes; review the index before retrying.")
                        return "blocked"
                    state.pop("pending")
                    pending = None
                elif not _own_commit(pending, head):
                    # A manual commit/push may have advanced both branches.
                    if head == upstream:
                        state.pop("pending")
                        _save(state)
                        return "already synced"
                    _save(state, "The data repo HEAD changed; push needs manual review.")
                    return "blocked"

            if not pending:
                if head != upstream:
                    _save(state, "The data repo is ahead, behind, or diverged; sync it manually first.")
                    return "blocked"
                if ml._git("diff", "--cached", "--name-only", "-z").stdout:
                    _save(state, "The data repo has staged changes; commit or unstage them first.")
                    return "blocked"
                for marker in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"):
                    git_path = Path(ml._git("rev-parse", "--git-path", marker).stdout.strip())
                    if (ml.DATA_DIR / git_path).exists():
                        _save(state, "A Git operation is in progress in the data repo.")
                        return "blocked"
                if not snapshot or now < state["eligible_at"]:
                    _save(state)
                    return "waiting for idle window" if snapshot else "no eligible changes"
                # Recheck immediately before staging. Non-Moosic writers should
                # also use flock() if they need a transaction with this command.
                paths = _dirty_paths()
                if paths != snapshot:
                    now = time.time()
                    state.update(snapshot=paths, observed_at=now,
                                 eligible_at=now + IDLE_SECONDS if paths else None)
                    _save(state)
                    return "library changed during checkpoint check"
                pending = {"base": head, "target": [branch, remote, ref], "paths": list(paths),
                           "marker": f"Moosic-Checkpoint: {uuid.uuid4()}"}
                state["pending"] = pending
                _save(state)
                literal = [f":(top,literal){p}" for p in paths]
                try:
                    ml._git("add", "-A", "--", *literal)
                    ml._git("commit", "-m", SUBJECT, "-m", pending["marker"], "--only", "--", *literal)
                except subprocess.SubprocessError:
                    # The index was clean when we began. Undo only our staging.
                    if ml._git("rev-parse", "HEAD").stdout.strip() == head:
                        ml._git("reset", "-q", "HEAD", "--", *literal)
                        state.pop("pending")
                        _save(state, "The data repo commit failed; see the local Git configuration and hooks.")
                        return "commit failed"
                head = ml._git("rev-parse", "HEAD").stdout.strip()
                if not _own_commit(pending, head):
                    _save(state, "The data repo HEAD changed; push needs manual review.")
                    return "blocked"
                state.update(snapshot={}, eligible_at=None)
                _save(state)

        # No library lock across the network. Push exactly our commit; no
        # force, pull, merge, or rebase. Retain pending intent after failures.
        try:
            ml._git("push", "--", remote, f"{head}:{ref}")
        except (OSError, subprocess.SubprocessError):
            _save(state, "Auto-commit push failed; the local checkpoint will be retried.")
            return "push failed"
        state.pop("pending")
        _save(state)
        return "checkpoint pushed"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute", action="store_true", help="Allow a checkpoint and push when eligible")
    args = parser.parse_args()
    if not args.execute or not enabled():
        print(json.dumps(status()))
        return 0
    try:
        result = run()
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"Auto-commit stopped: {exc}")
        return 1
    print(result)
    return int(result in {"push failed", "commit failed", "blocked"})


if __name__ == "__main__":
    raise SystemExit(main())
