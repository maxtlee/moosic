"""Private per-song ranking. Only the derived percentiles go to clients."""
from __future__ import annotations

import json
import math
import random
from fractions import Fraction

import musiclib as ml

DEFAULT_PERCENTILE = 80.0
ZERO = Fraction(0)
# A float is the true score. A sparse exact tiebreaker gives us room to insert
# between adjacent floats indefinitely without renormalizing anyone else's score.
Position = tuple[float, Fraction]


def _path():
    return ml.DATA_DIR / "listen_scores.json"


def _load() -> dict[str, Position] | None:
    try:
        data = json.loads(_path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    if data["version"] != 1:
        raise ValueError("unknown listen score file version")
    positions = {}
    for sid, value in data["scores"].items():
        score = float(value)
        if not math.isfinite(score):
            raise ValueError("listen scores must be finite")
        tie = data.get("ties", {}).get(sid)
        positions[sid] = (score, Fraction(int(tie[0], 16), int(tie[1], 16)) if tie else ZERO)
    if len(set(positions.values())) != len(positions):
        raise ValueError("duplicate positions in listen score file")
    return positions


def _save(positions: dict[str, Position]) -> None:
    ordered = sorted(positions.items())
    ml._write_json(_path(), {
        "version": 1,
        "scores": {sid: score for sid, (score, _) in ordered},
        "ties": {sid: [hex(tie.numerator), hex(tie.denominator)]
                 for sid, (_, tie) in ordered if tie},
    })


def _beyond(pos: Position, direction: int) -> Position:
    score, tie = pos
    candidate = score + direction
    if candidate == score:
        candidate = math.nextafter(score, math.copysign(math.inf, direction))
    return (candidate, ZERO) if math.isfinite(candidate) else (score, tie + direction)


def _between(left: Position | None, right: Position | None) -> Position:
    if left is None:
        return _beyond(right, -1) if right is not None else (0.0, ZERO)
    if right is None:
        return _beyond(left, 1)
    lo, hi = left[0], right[0]
    if lo == hi:
        return lo, (left[1] + right[1]) / 2
    mid = lo / 2 + hi / 2  # avoid overflow even near float limits
    if lo < mid < hi:
        return mid, ZERO
    return lo, left[1] + 1  # no float fits; still strictly before right


def _spread(ids: list[str], start: int, end: int, left: Position | None,
            right: Position | None, positions: dict[str, Position]) -> None:
    """Insert a batch in one gap, bisecting to avoid unnecessarily tight gaps."""
    if start >= end:
        return
    mid = (start + end) // 2
    pos = positions[ids[mid]] = _between(left, right)
    _spread(ids, start, mid, left, pos, positions)
    _spread(ids, mid + 1, end, pos, right, positions)


def _ids(master: dict) -> set[str]:
    return {s["id"] for s in master.get("songs", []) if s.get("id")}


def _index(percentile: float, last_index: int) -> int:
    return math.floor(percentile * last_index / 100 + 0.5)


def _percentiles(ids: set[str], positions: dict[str, Position]) -> dict[str, float]:
    if len(ids) == 1:
        return dict.fromkeys(ids, 100.0)
    return {sid: 100 * i / (len(ids) - 1)
            for i, sid in enumerate(sorted(ids, key=positions.__getitem__))}


def _ensure(ids: set[str], positions: dict[str, Position] | None) -> dict[str, Position]:
    """Initialize only missing entries while holding the library write lock."""
    if positions is None:
        positions = {}
        legacy = ml.load_ratings()
        seen: dict[float, int] = {}
        for sid in sorted(ids & legacy.keys()):
            current = legacy[sid]
            if not 0.0 <= current <= 1.0:
                continue
            score = current + 0.1 * random.random()
            tie = seen.get(score, 0)
            positions[sid] = (score, Fraction(tie) if tie else ZERO)
            seen[score] = tie + 1
    elif ids == positions.keys():
        return positions
    else:
        positions = {sid: pos for sid, pos in positions.items() if sid in ids}
    missing = sorted(ids - positions.keys())
    if missing:
        ordered = sorted(positions[sid] for sid in ids if sid in positions)
        # Center the incoming block on p80 of the final library; clamp when
        # there aren't enough rated songs to put the entire block there.
        slot = min(len(ordered), max(0, _index(DEFAULT_PERCENTILE, len(ids) - 1) - len(missing) // 2))
        random.shuffle(missing)
        _spread(missing, 0, len(missing), ordered[slot - 1] if slot else None,
                ordered[slot] if slot < len(ordered) else None, positions)
    if ids:
        _save(positions)
    return positions


def snapshot() -> tuple[dict, dict[str, float]]:
    """Rank a whole-library snapshot, persisting first-use seeds once."""
    master = ml.load_master()
    ids = _ids(master)
    positions = _load()
    if ids and (positions is None or ids != positions.keys()):
        with ml.flock():
            master = ml.load_master()
            ids = _ids(master)
            positions = _ensure(ids, _load())
    return master, _percentiles(ids, positions or {})


def override(sid: str, percentile: float) -> dict[str, float]:
    """Move one song to the nearest attainable rank, leaving all others intact."""
    if not 0 <= percentile <= 100:
        raise ValueError("percentile must be between 0 and 100")
    with ml.flock():
        ids = _ids(ml.load_master())
        if sid not in ids:
            raise KeyError(sid)
        positions = _ensure(ids, _load())
        ordered = sorted(ids, key=positions.__getitem__)
        slot = _index(percentile, len(ordered) - 1)
        if ordered[slot] != sid:
            ordered.remove(sid)
            positions[sid] = _between(positions[ordered[slot - 1]] if slot else None,
                                      positions[ordered[slot]] if slot < len(ordered) else None)
            _save(positions)
            ordered.insert(slot, sid)
        return {song_id: 100 * i / (len(ordered) - 1) if len(ordered) > 1 else 100.0
                for i, song_id in enumerate(ordered)}


def adjust(sid: str, delta: float) -> float:
    """Future tuning hook: add a finite delta; return the new public percentile."""
    with ml.flock():
        ids = _ids(ml.load_master())
        if sid not in ids:
            raise KeyError(sid)
        positions = _ensure(ids, _load())
        old = positions[sid][0]
        score = old + delta
        if not math.isfinite(score):
            raise ValueError("listen score must stay finite")
        if score != old:
            # Preserve the order of other songs even when the new float ties.
            top_tie = max((tie for value, tie in positions.values() if value == score), default=-1)
            positions[sid] = (score, max(ZERO, top_tie + 1))
            _save(positions)
        return _percentiles(ids, positions)[sid]


def rekey(master: dict, old: str, new: str) -> None:
    """Caller holds the library lock and has not replaced the old master id yet."""
    positions = _ensure(_ids(master), _load())
    positions[new] = positions.pop(old)
    _save(positions)


def remove(sid: str) -> None:
    """Caller holds the library lock."""
    positions = _load()
    if positions and sid in positions:
        del positions[sid]
        _save(positions)
