from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest

from app import db as db_module
from app.database_lifecycle import (
    REBUILD_CONFIRMATION,
    database_status,
    initialize_or_report,
    rebuild_database_v2,
)
from app.db import DB_SCHEMA_VERSION


def test_new_database_initializes_directly() -> None:
    with TemporaryDirectory() as directory:
        path = Path(directory) / "new.db"
        state = initialize_or_report(path)
        assert state["status"] == "ready"
        assert state["schema_version"] == DB_SCHEMA_VERSION


def test_legacy_database_requires_confirmation_then_is_backed_up_and_rebuilt() -> None:
    with TemporaryDirectory() as directory:
        path = Path(directory) / "legacy.db"
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute("CREATE TABLE legacy_marker (value TEXT NOT NULL)")
            conn.execute("INSERT INTO legacy_marker (value) VALUES ('keep me')")

        assert initialize_or_report(path)["status"] == "requires_rebuild"
        with pytest.raises(ValueError):
            rebuild_database_v2("", path)
        assert database_status(path)["status"] == "requires_rebuild"

        rebuilt = rebuild_database_v2(REBUILD_CONFIRMATION, path)
        assert rebuilt["status"] == "ready"
        backup_path = Path(rebuilt["backup_path"])
        assert backup_path.exists()
        with closing(sqlite3.connect(backup_path)) as conn, conn:
            assert conn.execute("SELECT value FROM legacy_marker").fetchone()[0] == "keep me"
        with closing(sqlite3.connect(path)) as conn, conn:
            tables = {
                row[0]
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
            }
        assert "library_knowledge" in tables
        assert "candidate_memory_items" not in tables
        assert "legacy_marker" not in tables


def test_legacy_bosscopilot_database_is_renamed_on_adoption(monkeypatch: pytest.MonkeyPatch) -> None:
    with TemporaryDirectory() as directory:
        legacy_path = Path(directory) / "bosscopilot.db"
        new_path = Path(directory) / "tuantuan.db"
        with closing(sqlite3.connect(legacy_path)) as conn, conn:
            conn.execute("CREATE TABLE marker (value TEXT NOT NULL)")
            conn.execute("INSERT INTO marker (value) VALUES ('legacy data')")
        Path(f"{legacy_path}-wal").touch()

        monkeypatch.setattr(db_module, "LEGACY_DB_PATH", legacy_path)
        monkeypatch.setattr(db_module, "DB_PATH", new_path)
        db_module.adopt_legacy_database()

        assert not legacy_path.exists()
        assert not Path(f"{legacy_path}-wal").exists()
        assert Path(f"{new_path}-wal").exists()
        with closing(sqlite3.connect(new_path)) as conn, conn:
            assert conn.execute("SELECT value FROM marker").fetchone()[0] == "legacy data"

        # Re-running after adoption must be a no-op.
        db_module.adopt_legacy_database()
        assert new_path.exists()


def test_existing_migration_ledger_receives_additive_upgrade() -> None:
    from app.compatibility.schema_v22 import init_db as init_v22
    with TemporaryDirectory() as directory:
        path = Path(directory) / "existing.db"
        init_v22(path)
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute("DELETE FROM schema_migrations WHERE version >= 22")
            conn.execute("DROP TABLE library_sources")
        upgraded = initialize_or_report(path)
        assert upgraded["status"] == "ready"
        assert upgraded["schema_version"] == DB_SCHEMA_VERSION
        with closing(sqlite3.connect(path)) as conn, conn:
            assert conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'library_knowledge'").fetchone()
            assert conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'library_sources'").fetchone()


def test_fresh_application_startup_without_users(tmp_path, monkeypatch) -> None:
    from app import main as main_module
    from app.workspace import auth_db_path, list_user_ids

    monkeypatch.setattr(db_module, "DB_PATH", tmp_path / "tuantuan.db")
    monkeypatch.setattr(db_module, "LEGACY_DB_PATH", tmp_path / "bosscopilot.db")
    main_module.startup()
    main_module.startup()
    assert auth_db_path().exists()
    assert list_user_ids() == []
    assert not db_module.DB_PATH.exists()


def test_newer_schema_version_reports_requires_upgrade_without_touching_db() -> None:
    with TemporaryDirectory() as directory:
        path = Path(directory) / "newer.db"
        db_module.init_db(path)
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute(
                "INSERT INTO schema_migrations (version, name) VALUES (?, 'future_schema')",
                (DB_SCHEMA_VERSION + 1,),
            )
        db_module.invalidate_db_cache(path)

        assert database_status(path)["status"] == "requires_upgrade"
        reported = initialize_or_report(path)
        assert reported["status"] == "requires_upgrade"
        assert reported["schema_version"] == DB_SCHEMA_VERSION + 1
        assert reported["required_schema_version"] == DB_SCHEMA_VERSION
        with closing(sqlite3.connect(path)) as conn:
            max_ver = conn.execute("SELECT MAX(version) FROM schema_migrations").fetchone()[0]
        assert max_ver == DB_SCHEMA_VERSION + 1


def test_corrupted_database_can_be_backed_up_and_rebuilt() -> None:
    raw_corrupt = b"not-a-valid-sqlite-database"
    with TemporaryDirectory() as directory:
        path = Path(directory) / "corrupt.db"
        path.write_bytes(raw_corrupt)

        assert database_status(path)["status"] == "requires_rebuild"
        assert initialize_or_report(path)["status"] == "requires_rebuild"

        rebuilt = rebuild_database_v2(REBUILD_CONFIRMATION, path)
        assert rebuilt["status"] == "ready"
        backup_path = Path(rebuilt["backup_path"])
        assert backup_path.read_bytes() == raw_corrupt
        with closing(sqlite3.connect(path)) as conn:
            tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        assert "conversations" in tables


def test_startup_and_recovery_endpoints_survive_broken_workspace_db(tmp_path, monkeypatch) -> None:
    from fastapi.testclient import TestClient
    from app.agent.run_store import AgentRunStore
    from app.api.system import startup
    from app.chat.conversations import create_conversation
    from app.main import app
    from app.workspace import invalidate_workspace_cache, use_workspace, workspace_db_path, workspace_root_for

    monkeypatch.setattr(db_module, "DB_PATH", tmp_path / "tuantuan.db")
    monkeypatch.setattr(db_module, "LEGACY_DB_PATH", tmp_path / "bosscopilot.db")
    db_module.invalidate_db_cache()
    invalidate_workspace_cache()
    try:
        anon = TestClient(app)
        admin_res = anon.post("/auth/bootstrap", json={"email": "admin@example.com", "password": "a-long-test-password"})
        assert admin_res.status_code == 200, admin_res.text
        user2_res = anon.post("/auth/register", json={"email": "user2@example.com", "password": "a-long-test-password"})
        assert user2_res.status_code == 200, user2_res.text
        admin_id = admin_res.json()["user"]["id"]
        user2_id = user2_res.json()["user"]["id"]

        with use_workspace(user2_id):
            cid = create_conversation("健康用户对话")["id"]
            AgentRunStore().start_run("run-active-u2", conversation_id=cid, task_id=None, user_content="测试恢复")

        broken_db = workspace_db_path(workspace_root_for(admin_id))
        broken_db.write_bytes(b"corrupted-workspace-bytes")
        db_module.invalidate_db_cache()
        invalidate_workspace_cache()

        # 启动隔离应放过损坏工作区，同时完成其他健康工作区的中断 run 恢复。
        startup()
        assert initialize_or_report()["status"] == "requires_rebuild"
        with use_workspace(user2_id):
            assert AgentRunStore().get_run("run-active-u2")["status"] == "interrupted"

        # 管理员工作区损坏时仍可登录、查看 /auth/me、检查 /system/database-status 并重建恢复。
        login_res = anon.post("/auth/login", json={"email": "admin@example.com", "password": "a-long-test-password"})
        assert login_res.status_code == 200, login_res.text
        headers = {"Authorization": f"Bearer {login_res.json()['access_token']}"}
        assert anon.get("/auth/me", headers=headers).status_code == 200
        status_res = anon.get("/system/database-status", headers=headers)
        assert status_res.status_code == 200
        assert status_res.json()["status"] == "requires_rebuild"

        rebuilt_res = anon.post("/system/database-rebuild", headers=headers, json={"confirmation": REBUILD_CONFIRMATION})
        assert rebuilt_res.status_code == 200, rebuilt_res.text
        assert rebuilt_res.json()["status"] == "ready"
        assert anon.get("/conversations", headers=headers).status_code == 200
    finally:
        db_module.invalidate_db_cache()
        invalidate_workspace_cache()


def test_database_status_hides_path_from_non_admin(tmp_path, monkeypatch) -> None:
    from fastapi.testclient import TestClient
    from app.main import app
    from app.workspace import invalidate_workspace_cache

    monkeypatch.setattr(db_module, "DB_PATH", tmp_path / "tuantuan.db")
    monkeypatch.setattr(db_module, "LEGACY_DB_PATH", tmp_path / "bosscopilot.db")
    db_module.invalidate_db_cache()
    invalidate_workspace_cache()
    try:
        client = TestClient(app)
        admin_res = client.post("/auth/bootstrap", json={"email": "admin@example.com", "password": "a-long-test-password"})
        assert admin_res.status_code == 200, admin_res.text
        user_res = client.post("/auth/register", json={"email": "member@example.com", "password": "a-long-test-password"})
        assert user_res.status_code == 200, user_res.text

        anon_status = client.get("/system/database-status")
        assert anon_status.status_code == 401

        user_status = client.get("/system/database-status", headers={"Authorization": f"Bearer {user_res.json()['access_token']}"})
        assert user_status.status_code == 200
        assert "database_path" not in user_status.json()

        admin_status = client.get("/system/database-status", headers={"Authorization": f"Bearer {admin_res.json()['access_token']}"})
        assert admin_status.status_code == 200
        assert "database_path" in admin_status.json()
    finally:
        db_module.invalidate_db_cache()
        invalidate_workspace_cache()
