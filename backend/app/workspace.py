"""Per-user workspace routing.

Business data stays in a single-tenant SQLite schema. Isolation comes from
pointing ``connect()`` and current document/attachment storage at
``<data>/workspaces/<user_id>/`` for the authenticated request.
"""

from __future__ import annotations

import logging
import os
import sqlite3
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

from . import db as db_module
from .branding import DATABASE_NAME, LEGACY_DATABASE_NAMES, adopt_database


def workspace_db_path(root: Path) -> Path:
    return adopt_database(root)


_user_id: ContextVar[int | None] = ContextVar("workspace_user_id", default=None)
_root: ContextVar[Path | None] = ContextVar("workspace_root", default=None)


def data_dir() -> Path:
    return db_module.DB_PATH.parent


def auth_db_path() -> Path:
    return data_dir() / "auth.db"


def workspaces_dir() -> Path:
    return data_dir() / "workspaces"


def workspace_root_for(user_id: int) -> Path:
    return workspaces_dir() / str(user_id)


def current_user_id() -> int | None:
    return _user_id.get()


def current_workspace_root() -> Path | None:
    return _root.get()


def current_workspace_db() -> Path | None:
    root = _root.get()
    return workspace_db_path(root) if root is not None else None


def snapshot_workspace() -> tuple[int | None, Path | None]:
    return _user_id.get(), _root.get()


@contextmanager
def use_workspace(user_id: int, root: Path | None = None) -> Iterator[Path]:
    resolved = Path(root) if root is not None else workspace_root_for(user_id)
    token_user = _user_id.set(user_id)
    token_root = _root.set(resolved)
    try:
        yield resolved
    finally:
        _user_id.reset(token_user)
        _root.reset(token_root)


_init_cache_lock = threading.RLock()
_initialized_auth_dbs: dict[str, tuple[int, int]] = {}
_initialized_workspaces: dict[str, tuple[int, int]] = {}


def _file_identity(path: Path) -> tuple[int, int] | None:
    try:
        stat = os.stat(path)
    except FileNotFoundError:
        return None
    return (stat.st_dev, stat.st_ino)


def invalidate_workspace_cache(db_path: str | Path | None = None) -> None:
    """清除 auth.db 与工作区数据库初始化缓存。"""
    with _init_cache_lock:
        if db_path is None:
            _initialized_auth_dbs.clear()
            _initialized_workspaces.clear()
            return
        key = str(Path(db_path).resolve())
        _initialized_auth_dbs.pop(key, None)
        _initialized_workspaces.pop(key, None)


def mark_workspace_initialized(db_path: Path) -> None:
    """记录指定工作区数据库已完成当前版本初始化。"""
    ident = _file_identity(db_path)
    if ident is None:
        return
    key = str(db_path.resolve())
    with _init_cache_lock:
        _initialized_workspaces[key] = ident


def ensure_workspace_db(db_path: Path) -> None:
    """按进程级文件身份缓存初始化工作区数据库，避免热路径重复迁移与扩展播种。"""
    key = str(db_path.resolve())
    ident = _file_identity(db_path)
    if ident is not None:
        with _init_cache_lock:
            if _initialized_workspaces.get(key) == ident:
                return
    db_module.init_db(db_path)
    mark_workspace_initialized(db_path)


def init_auth_db() -> None:
    """初始化或升级本机认证库，数据库错误由调用方处理。"""
    path = auth_db_path()
    key = str(path.resolve())
    ident = _file_identity(path)
    if ident is not None:
        with _init_cache_lock:
            if _initialized_auth_dbs.get(key) == ident:
                return
    with _init_cache_lock:
        ident = _file_identity(path)
        if ident is not None and _initialized_auth_dbs.get(key) == ident:
            return
        with db_module.connect(path) as conn:
            from .persistence.schema import AUTH_SCHEMA
            conn.executescript(AUTH_SCHEMA)
            # 将列检查和迁移串行化，避免多个进程同时升级同一个旧库。
            conn.execute("BEGIN IMMEDIATE")
            columns = {row["name"] for row in conn.execute("PRAGMA table_info(users)")}
            if "display_name" not in columns:
                conn.execute("ALTER TABLE users ADD COLUMN display_name TEXT NOT NULL DEFAULT ''")
            if "avatar_relpath" not in columns:
                conn.execute("ALTER TABLE users ADD COLUMN avatar_relpath TEXT NOT NULL DEFAULT ''")
            if "role" not in columns:
                conn.execute("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'")
            if "status" not in columns:
                conn.execute("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'")
            attempt_columns = {row["name"] for row in conn.execute("PRAGMA table_info(auth_login_attempts)")}
            if "email_hash" not in attempt_columns:
                conn.execute("ALTER TABLE auth_login_attempts ADD COLUMN email_hash TEXT NOT NULL DEFAULT ''")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_auth_login_attempts_email_hash ON auth_login_attempts(email_hash)")
            session_columns = {row["name"] for row in conn.execute("PRAGMA table_info(auth_sessions)")}
            for col_name, col_def in (
                ("created_at", "INTEGER NOT NULL DEFAULT 0"),
                ("last_used_at", "INTEGER NOT NULL DEFAULT 0"),
                ("user_agent", "TEXT NOT NULL DEFAULT ''"),
                ("ip_hint", "TEXT NOT NULL DEFAULT ''"),
                ("persistent", "INTEGER NOT NULL DEFAULT 0"),
                ("max_expires_at", "INTEGER NOT NULL DEFAULT 0"),
            ):
                if col_name not in session_columns:
                    conn.execute(f"ALTER TABLE auth_sessions ADD COLUMN {col_name} {col_def}")
            challenge_sql_row = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'auth_email_otp_challenges'"
            ).fetchone()
            challenge_sql = str(challenge_sql_row["sql"] or "") if challenge_sql_row else ""
            if challenge_sql and any(
                tag not in challenge_sql for tag in ("'reset_password'", "'bind_email'", "'security_verify'")
            ):
                conn.execute(
                    """
                    CREATE TABLE auth_email_otp_challenges_v2 (
                        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                        purpose TEXT NOT NULL CHECK (purpose IN ('enable', 'login', 'reset_password', 'bind_email', 'security_verify')),
                        email TEXT NOT NULL,
                        nonce TEXT NOT NULL UNIQUE,
                        code_mac TEXT NOT NULL,
                        expires_at REAL NOT NULL,
                        wrong_attempts INTEGER NOT NULL DEFAULT 0 CHECK (wrong_attempts BETWEEN 0 AND 5),
                        delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
                        PRIMARY KEY (user_id, purpose)
                    )
                    """
                )
                conn.execute(
                    """
                    INSERT INTO auth_email_otp_challenges_v2
                        (user_id, purpose, email, nonce, code_mac, expires_at, wrong_attempts, delivered)
                    SELECT user_id, purpose, email, nonce, code_mac, expires_at, wrong_attempts, delivered
                    FROM auth_email_otp_challenges
                    """
                )
                conn.execute("DROP TABLE auth_email_otp_challenges")
                conn.execute("ALTER TABLE auth_email_otp_challenges_v2 RENAME TO auth_email_otp_challenges")
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_auth_email_otp_challenges_expiry ON auth_email_otp_challenges(expires_at)"
                )
            # 升级前没有角色：最早创建的账户视为管理员，保证旧部署仍有人能进管理端。
            conn.execute("UPDATE users SET role = 'admin' WHERE id = (SELECT MIN(id) FROM users) AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin')")
        new_ident = _file_identity(path)
        if new_ident is not None:
            _initialized_auth_dbs[key] = new_ident


def list_user_ids() -> list[int]:
    path = auth_db_path()
    if not path.exists():
        return []
    with db_module.connect(path) as conn:
        tables = {
            str(row[0])
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
        if "users" not in tables:
            return []
        rows = conn.execute("SELECT id FROM users ORDER BY id ASC").fetchall()
    return [int(row["id"]) for row in rows]


def existing_workspace_roots() -> list[Path]:
    root = workspaces_dir()
    if not root.exists():
        return []
    return sorted(
        path
        for path in root.iterdir()
        if path.is_dir() and any((path / name).exists() for name in (DATABASE_NAME, *LEGACY_DATABASE_NAMES))
    )


def single_workspace_root() -> Path | None:
    roots = existing_workspace_roots()
    return roots[0] if len(roots) == 1 else None


def resolve_db_path(explicit: str | Path | None = None) -> Path:
    if explicit is not None:
        return Path(explicit)
    current = current_workspace_db()
    if current is not None:
        return current
    if db_module.DB_PATH.exists():
        return db_module.DB_PATH
    only = single_workspace_root()
    if only is not None:
        return workspace_db_path(only)
    return db_module.DB_PATH


def resolve_document_dir(explicit: str | Path | None = None) -> Path:
    if explicit is not None:
        resolved = Path(explicit)
        return resolved.parent if resolved.suffix else resolved
    current = current_workspace_root()
    if current is not None:
        return current
    if (data_dir() / "career-profile.md").exists():
        return data_dir()
    only = single_workspace_root()
    if only is not None:
        return only
    return data_dir()


def attachments_dir() -> Path:
    current = current_workspace_root()
    if current is not None:
        return current / "attachments"
    only = single_workspace_root()
    if only is not None:
        return only / "attachments"
    return data_dir() / "attachments"


def _move_path(source: Path, destination: Path) -> None:
    if not source.exists() or source.resolve() == destination.resolve():
        return
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if destination.exists():
        return
    source.rename(destination)


def _move_sqlite(source: Path, destination: Path) -> None:
    if not source.exists() or source.resolve() == destination.resolve():
        return
    if source.resolve() == auth_db_path().resolve():
        return
    _move_path(source, destination)
    for suffix in ("-wal", "-shm"):
        sidecar = Path(f"{source}{suffix}")
        if sidecar.exists():
            sidecar.rename(Path(f"{destination}{suffix}"))


def _legacy_payload_exists() -> bool:
    if db_module.DB_PATH.exists() and db_module.DB_PATH.stat().st_size > 0:
        if db_module.DB_PATH.resolve() == auth_db_path().resolve():
            return False
        return True
    if (data_dir() / "career-profile.md").exists():
        return True
    attachments = data_dir() / "attachments"
    return attachments.exists() and any(attachments.iterdir())


def adopt_legacy_into(root: Path) -> None:
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    _move_sqlite(db_module.DB_PATH, workspace_db_path(root))
    _move_path(data_dir() / "career-profile.md", root / "career-profile.md")
    _move_path(data_dir() / "attachments", root / "attachments")


def migrate_users_from_legacy_db() -> None:
    """Copy ``users`` rows out of a pre-split instance database into auth.db."""
    init_auth_db()
    source = db_module.DB_PATH
    if not source.exists() or source.resolve() == auth_db_path().resolve():
        return
    try:
        with db_module.connect(source) as conn:
            tables = {
                str(row[0])
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
            }
            if "users" not in tables:
                return
            rows = conn.execute(
                "SELECT id, email, password_hash, created_at FROM users"
            ).fetchall()
    except sqlite3.DatabaseError:
        return
    if not rows:
        return
    with db_module.connect(auth_db_path()) as dest:
        if dest.execute("SELECT 1 FROM users LIMIT 1").fetchone() is not None:
            return
        for row in rows:
            dest.execute(
                "INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)",
                (row["id"], row["email"], row["password_hash"], row["created_at"]),
            )


def ensure_workspace(user_id: int) -> Path:
    """Create or adopt the on-disk workspace for ``user_id`` and apply migrations."""
    root = workspace_root_for(user_id)
    db_file = workspace_db_path(root)
    key = str(db_file.resolve())
    ident = _file_identity(db_file)
    if ident is not None:
        with _init_cache_lock:
            if _initialized_workspaces.get(key) == ident:
                return root
    if not db_file.exists() and _legacy_payload_exists() and list_user_ids()[:1] == [user_id]:
        adopt_legacy_into(root)
        db_file = workspace_db_path(root)
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    ensure_workspace_db(db_file)
    return root


def migrate_legacy_workspaces() -> None:
    """On startup: extract users, then give the first account any leftover instance data."""
    init_auth_db()
    migrate_users_from_legacy_db()
    user_ids = list_user_ids()
    if not user_ids:
        return
    logger = logging.getLogger(__name__)
    for user_id in user_ids:
        try:
            ensure_workspace(user_id)
        except (sqlite3.DatabaseError, ValueError) as exc:
            logger.warning("工作区 %s 初始化失败，已跳过等待恢复: %s", user_id, exc)


def bind_workspace(target: Callable[..., Any], *args: Any, **kwargs: Any) -> Callable[[], None]:
    """Bind a callable to the current workspace for FastAPI BackgroundTasks."""
    user_id, root = snapshot_workspace()

    def runner() -> None:
        if user_id is not None and root is not None:
            with use_workspace(user_id, root):
                target(*args, **kwargs)
            return
        target(*args, **kwargs)

    return runner


def spawn_thread(
    target: Callable[..., Any],
    *,
    name: str | None = None,
    args: tuple[Any, ...] = (),
    kwargs: dict[str, Any] | None = None,
) -> threading.Thread:
    """Start a daemon thread that keeps the current workspace context."""
    user_id, root = snapshot_workspace()
    payload = kwargs or {}

    def runner() -> None:
        if user_id is not None and root is not None:
            with use_workspace(user_id, root):
                target(*args, **payload)
            return
        target(*args, **payload)

    thread = threading.Thread(target=runner, daemon=True, name=name)
    thread.start()
    return thread
