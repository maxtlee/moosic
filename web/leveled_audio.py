"""Render seekable MP3 playback copies without altering the source library."""

from __future__ import annotations

import argparse
import hashlib
import logging
import math
import os
import shutil
import stat
import subprocess
import tempfile
import threading
from pathlib import Path


log = logging.getLogger(__name__)
CACHE_DIR = Path(os.environ.get("MOOSIC_LEVELED_CACHE") or (
    Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "moosic" / "leveled"
)).expanduser()
# Bump if the encoding/filter settings change. The browser uses this revision too.
ENCODING = "1"
_encoders = threading.BoundedSemaphore(2)
_locks = tuple(threading.Lock() for _ in range(32))


def source_revision(path: Path) -> str | None:
    try:
        st = path.stat()
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    return f"{ENCODING}-{st.st_size:x}-{st.st_mtime_ns:x}-{st.st_ctime_ns:x}"


def stored_gain(value: object) -> float:
    try:
        gain = float(value)
    except (TypeError, ValueError, OverflowError):
        return 0.0
    return round(max(-24.0, min(24.0, gain)), 2) if math.isfinite(gain) else 0.0


def playback_copy(source: Path, gain: float, *, revision: str | None = None) -> Path | None:
    """Return the complete rendition, or None if it could not be rendered."""
    gain = stored_gain(gain)
    current = source_revision(source)
    if current is None or (revision is not None and current != revision):
        return None
    if not gain:
        return source
    revision = current
    key = hashlib.sha256(f"{source}\0{revision}\0{gain:.2f}".encode()).hexdigest()
    output = CACHE_DIR / f"{key}.mp3"
    if output.is_file():
        return output
    # Coalesce simultaneous range requests. Limit the number of encoders the
    # public playback endpoint can start, even if different tracks are requested.
    lock = _locks[int(key[:2], 16) % len(_locks)]
    if not lock.acquire(timeout=20):
        return None
    try:
        if output.is_file():
            return output
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg or not _encoders.acquire(timeout=10):
            return None
        tmp = None
        try:
            CACHE_DIR.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=CACHE_DIR, suffix=".tmp", delete=False) as f:
                tmp = Path(f.name)
            af = f"volume={gain:.2f}dB"
            if gain > 0:
                # Protect louder peaks on boosts without applying makeup gain.
                af += ",alimiter=limit=0.7943:level=0:latency=1"
            subprocess.run(
                [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                 "-threads", "1", "-filter_threads", "1", "-i", str(source),
                 "-map", "0:a:0", "-map_metadata", "-1", "-af", af,
                 "-c:a", "libmp3lame", "-b:a", "192k", "-f", "mp3", str(tmp)],
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=60, check=True,
            )
            if not tmp.stat().st_size or source_revision(source) != revision:
                return None
            tmp.replace(output)
            return output
        except (OSError, subprocess.SubprocessError) as exc:
            log.warning("Could not level %s: %s", source.name, exc)
            return None
        finally:
            _encoders.release()
            if tmp is not None:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    log.warning("Could not remove incomplete playback copy %s", tmp)
    finally:
        lock.release()


def main() -> int:
    """Optionally warm the cache before first playback; no writes by default."""
    import musiclib as ml

    parser = argparse.ArgumentParser(description=main.__doc__)
    parser.add_argument("--execute", action="store_true")
    args = parser.parse_args()
    gains = ml.load_gains()
    root = ml.ASSETS_DIR.resolve()
    paths = [(ml.asset_file(s).resolve(), stored_gain(gains.get(s.get("id"))))
             for s in ml.load_master().get("songs", [])]
    tracks = [(path, gain) for path, gain in paths
              if gain and root in path.parents and path.is_file()]
    print(f"Eligible tracks: {len(tracks)}; playback cache: {CACHE_DIR}", flush=True)
    if not args.execute:
        print("Dry run; pass --execute to render missing playback copies.")
        return 0
    failed = sum(playback_copy(path, gain) is None for path, gain in tracks)
    print(f"Ready: {len(tracks) - failed}; failed: {failed}")
    return int(failed > 0)


if __name__ == "__main__":
    raise SystemExit(main())
