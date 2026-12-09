from __future__ import annotations

import threading
from pathlib import Path

from .repository import ExtensionRepository
from .skills import parse_skill

BUILTIN_SKILLS: tuple[str, ...] = ("ppt-master", "imagegen")
BUILTIN_DIR = Path(__file__).parent / "builtin"

_skill_cache_lock = threading.Lock()
_skill_cache: dict[tuple[str, int, int], tuple[dict, str]] = {}


def _load_builtin_skill(source: Path) -> tuple[dict, str]:
    stat = source.stat()
    key = (str(source), stat.st_mtime_ns, stat.st_size)
    with _skill_cache_lock:
        cached = _skill_cache.get(key)
    if cached is not None:
        return dict(cached[0]), cached[1]
    metadata, content = parse_skill(source.read_text(encoding="utf-8"))
    metadata = {**metadata, "source": "builtin", "provider": "builtin"}
    with _skill_cache_lock:
        _skill_cache[key] = (metadata, content)
    return dict(metadata), content


def seed_builtin_extensions(db_path=None) -> None:
    """Install packaged skills as stable catalog rows.

    Idempotent: a row is created once with a fixed id, its content and revision
    follow the packaged file on later starts, and a user's disable/delete choice
    is never overridden.
    """
    repository = ExtensionRepository()
    for item_id in BUILTIN_SKILLS:
        source = BUILTIN_DIR / item_id / "SKILL.md"
        if not source.is_file():
            continue
        metadata, content = _load_builtin_skill(source)
        repository.seed_builtin("skill", item_id, metadata, content, db_path=db_path)
