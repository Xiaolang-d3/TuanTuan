from __future__ import annotations

from .branding import LEGACY_DATABASE_NAMES, env

import json
import os
import sqlite3
import threading
from contextlib import contextmanager
from collections.abc import Iterator
from pathlib import Path
from typing import Any, Iterable


ROOT_DIR = Path(__file__).resolve().parents[1]
# Desktop bundles are read-only after installation.  Let the launcher put all
# mutable state in the operating system's per-user application-data directory,
# while keeping the repository-local default for development and self-hosting.
DATA_DIR = Path(env("TUANTUAN_DATA_DIR", ROOT_DIR / "data")).expanduser()
DB_PATH = DATA_DIR / "tuantuan.db"
LEGACY_DB_PATH = DATA_DIR / LEGACY_DATABASE_NAMES[-1]
DB_SCHEMA_VERSION = 52

_db_state_lock = threading.Lock()
_configured_dbs: dict[str, tuple[int, int]] = {}
_db_write_versions: dict[str, int] = {}
_ALL_DOMAINS = ("memory", "settings", "library", "extensions")
_DDL_ACTIONS = frozenset({
    sqlite3.SQLITE_DROP_TABLE,
    sqlite3.SQLITE_ALTER_TABLE,
    sqlite3.SQLITE_DROP_VTABLE,
})
_WRITE_ACTIONS = frozenset({
    sqlite3.SQLITE_INSERT,
    sqlite3.SQLITE_UPDATE,
    sqlite3.SQLITE_DELETE,
})
_TABLE_DOMAINS: dict[str, str] = {
    "memory_summaries": "memory",
    "memory_rules": "memory",
    "agent_settings": "settings",
    "model_connections": "settings",
    "model_profiles": "settings",
    "model_routing_policy": "settings",
    "model_fallback_policy": "settings",
    "extension_catalog": "extensions",
    "library_sources": "library",
    "library_collections": "library",
    "library_collection_sources": "library",
    "library_folders": "library",
    "library_metadata": "library",
    "library_knowledge": "library",
    "library_evidence": "library",
    "knowledge_chunks": "library",
    "vec_knowledge": "library",
    "knowledge_index_meta": "library",
    "attachments": "library",
    "document_source_versions": "library",
    "document_source_state": "library",
    "projects": "library",
    "project_items": "library",
    "conversation_project_scopes": "library",
    "conversation_project_sources": "library",
}
_db_domain_versions: dict[tuple[str, str], int] = {}
_db_invalidation_epochs: dict[str, int] = {}
_global_invalidation_epoch = 0


def _resolve_path(db_path: str | Path | None = None) -> Path:
    if db_path is not None:
        return Path(db_path)
    from .workspace import resolve_db_path

    return resolve_db_path()


def _stat_identity(path: Path) -> tuple[int, int] | None:
    try:
        stat = os.stat(path)
    except FileNotFoundError:
        return None
    return (stat.st_dev, stat.st_ino)


def db_write_version(db_path: str | Path | None = None) -> int:
    """返回指定数据库经由 connect() 提交写入后的单调版本号。"""
    key = str(_resolve_path(db_path).resolve())
    with _db_state_lock:
        return _db_write_versions.get(key, 0)


def db_domain_version(domain: str, db_path: str | Path | None = None) -> int:
    """返回指定缓存域的写版本号，避免无关表写入误杀缓存。"""
    key = str(_resolve_path(db_path).resolve())
    with _db_state_lock:
        return (
            _global_invalidation_epoch
            + _db_invalidation_epochs.get(key, 0)
            + _db_domain_versions.get((key, domain), 0)
        )


def invalidate_db_cache(db_path: str | Path | None = None) -> None:
    """清除数据库的目录/WAL 初始化缓存并推进写版本号。"""
    global _global_invalidation_epoch
    if db_path is None:
        with _db_state_lock:
            _configured_dbs.clear()
            _global_invalidation_epoch += 1
            for key in list(_db_write_versions):
                _db_write_versions[key] += 1
        return
    key = str(_resolve_path(db_path).resolve())
    with _db_state_lock:
        _configured_dbs.pop(key, None)
        _db_invalidation_epochs[key] = _db_invalidation_epochs.get(key, 0) + 1
        _db_write_versions[key] = _db_write_versions.get(key, 0) + 1


def adopt_legacy_database() -> None:
    """Adopt historical instance databases before initializing current storage."""
    from .branding import adopt_database

    adopt_database(DB_PATH.parent)


@contextmanager
def connect(db_path: str | Path | None = None) -> Iterator[sqlite3.Connection]:
    path = _resolve_path(db_path)
    key = str(path.resolve())
    ident = _stat_identity(path)
    with _db_state_lock:
        needs_setup = ident is None or _configured_dbs.get(key) != ident
    if needs_setup:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            path.parent.chmod(0o700)
        except OSError:
            pass
    conn = sqlite3.connect(path, timeout=10)
    wrote = False
    touched_tables: set[str] = set()
    touched_all = False

    def _track_writes(
        action: int, arg1: str | None, _arg2: str | None, dbname: str | None, _source: str | None
    ) -> int:
        nonlocal touched_all
        if dbname != "temp":
            if action in _DDL_ACTIONS:
                if isinstance(arg1, str) and (arg1.lower() in _TABLE_DOMAINS or arg1.lower().startswith(("vec_knowledge", "knowledge_chunks_fts"))):
                    touched_tables.add(arg1.lower())
                else:
                    touched_all = True
            elif action in _WRITE_ACTIONS and isinstance(arg1, str):
                touched_tables.add(arg1.lower())
        return sqlite3.SQLITE_OK

    conn.set_authorizer(_track_writes)
    try:
        conn.row_factory = sqlite3.Row
        # 先设 busy_timeout，避免并发初始化启用 WAL 时立即触发 SQLITE_BUSY。
        conn.execute("PRAGMA busy_timeout = 10000")
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA synchronous = NORMAL")
        if needs_setup:
            conn.execute("PRAGMA journal_mode = WAL")
        yield conn
        wrote = conn.in_transaction or conn.total_changes > 0
        if conn.in_transaction:
            conn.commit()
    except Exception:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        conn.set_authorizer(None)
        conn.close()
        if needs_setup:
            try:
                path.chmod(0o600)
            except OSError:
                pass
        with _db_state_lock:
            if wrote:
                _db_write_versions[key] = _db_write_versions.get(key, 0) + 1
                if touched_all:
                    affected_domains: Iterable[str] = _ALL_DOMAINS
                else:
                    domains = {_TABLE_DOMAINS[table] for table in touched_tables if table in _TABLE_DOMAINS}
                    if any(table.startswith(("vec_knowledge", "knowledge_chunks_fts")) for table in touched_tables):
                        domains.add("library")
                    affected_domains = domains
                for domain in affected_domains:
                    _db_domain_versions[(key, domain)] = _db_domain_versions.get((key, domain), 0) + 1
            if needs_setup:
                new_ident = _stat_identity(path)
                if new_ident is not None:
                    _configured_dbs[key] = new_ident


def init_db(db_path: str | Path | None = None) -> None:
    from .persistence.upgrades import initialize_workspace
    initialize_workspace(db_path)


def row_to_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    result = dict(row)
    for key, value in list(result.items()):
        if key.endswith("_json") and isinstance(value, str):
            result[key.removesuffix("_json")] = json.loads(value or "[]")
            del result[key]
        elif key == "raw_json" and isinstance(value, str):
            result["raw"] = json.loads(value or "{}")
            del result[key]
    return result

def rows_to_dicts(rows: Iterable[sqlite3.Row]) -> list[dict[str, Any]]:
    return [row_to_dict(row) for row in rows if row is not None]

def json_dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)
