from __future__ import annotations

import asyncio
import sqlite3
from contextlib import contextmanager
from pathlib import Path

import pytest

from app import auth, db, secret_store
from app.agent import model_catalog, settings
from app.agent.run_cancellation import RunCancellationRequested, await_with_cancellation
from app.agent.run_store import AgentRunStore
from app.attachments.service import AttachmentStore, create_attachment, get_attachment, list_attachments, parse_attachment
from app.chat import conversations
from app.chat.conversations import create_conversation
from app.chat.service import refresh_conversation_summary, save_chat_message
from app.database_lifecycle import REBUILD_CONFIRMATION, rebuild_database_v2
from app.extensions.contracts import ExtensionContext
from app.jobs.repository import JobRepository
from app.library.sources import create_text_source, list_sources
from app.main import app
from app.persistence import upgrades
from app.workspace import ensure_workspace, use_workspace
from api_client import create_authenticated_client


def test_sqlite_wal_normal_sync_and_readonly_skips_write_tracking_and_chmod(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "workspace.db"
    db.init_db(path)

    with db.connect(path) as conn:
        assert conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
        assert conn.execute("PRAGMA synchronous").fetchone()[0] == 1

    base_version = db.db_write_version(path)
    chmod_calls: list[Path] = []
    original_chmod = Path.chmod

    def tracked_chmod(self: Path, mode: int, *args, **kwargs) -> None:
        if self.resolve() == path.resolve():
            chmod_calls.append(self)
        return original_chmod(self, mode, *args, **kwargs)

    monkeypatch.setattr(Path, "chmod", tracked_chmod)

    with db.connect(path) as conn:
        assert conn.execute("SELECT MAX(version) FROM schema_migrations").fetchone()[0] == db.DB_SCHEMA_VERSION
    assert db.db_write_version(path) == base_version
    assert chmod_calls == []

    with db.connect(path) as conn:
        conn.execute("UPDATE agent_settings SET display_name = '团团测试' WHERE id = 1")
    assert db.db_write_version(path) == base_version + 1

    rebuilt = rebuild_database_v2(REBUILD_CONFIRMATION, path)
    assert rebuilt["status"] == "ready"
    with db.connect(path) as conn:
        assert conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
        assert conn.execute("PRAGMA synchronous").fetchone()[0] == 1


def test_auth_and_workspace_init_cached_across_requests_and_routes_reuse_middleware_user(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import admin as admin_api, authentication as auth_api
    from app.extensions import seed

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "tuantuan.db")
    with create_authenticated_client(app) as client:
        # 首次请求预热中间件与路由缓存。
        assert client.get("/auth/me").status_code == 200
        assert client.get("/admin/me").status_code == 200

        counts = {"auth_db_writes": 0, "upgrade": 0, "seed": 0, "auth_current": 0, "admin_current": 0, "admin_auth_connects": 0}
        orig_upgrade = upgrades.initialize_workspace
        orig_seed = seed.seed_builtin_extensions
        orig_auth_current = auth_api.current_user
        orig_admin_current = admin_api.current_user
        auth_db_file = auth.auth_db_path()
        base_auth_write_version = db.db_write_version(auth_db_file)
        orig_db_connect = db.connect
        counting_admin = False

        def tracked_connect(target=None):
            if counting_admin and target is not None and Path(target).resolve() == auth_db_file.resolve():
                counts["admin_auth_connects"] += 1
            return orig_db_connect(target)

        def count_upgrade(*args, **kwargs):
            counts["upgrade"] += 1
            return orig_upgrade(*args, **kwargs)

        def count_seed(*args, **kwargs):
            counts["seed"] += 1
            return orig_seed(*args, **kwargs)

        def count_auth_current(*args, **kwargs):
            counts["auth_current"] += 1
            return orig_auth_current(*args, **kwargs)

        def count_admin_current(*args, **kwargs):
            counts["admin_current"] += 1
            return orig_admin_current(*args, **kwargs)

        monkeypatch.setattr(auth, "connect", tracked_connect)
        monkeypatch.setattr(upgrades, "initialize_workspace", count_upgrade)
        monkeypatch.setattr(seed, "seed_builtin_extensions", count_seed)
        monkeypatch.setattr(auth_api, "current_user", count_auth_current)
        monkeypatch.setattr(admin_api, "current_user", count_admin_current)

        for _ in range(3):
            assert client.get("/auth/me").status_code == 200
            counting_admin = True
            assert client.get("/admin/me").status_code == 200
            counting_admin = False
            assert client.get("/conversations").status_code == 200

        counts["auth_db_writes"] = db.db_write_version(auth_db_file) - base_auth_write_version
        # 每次 /admin/me 只应由中间件打开 1 次 auth.db 校验会话，0 次 init_auth_db DDL/写锁。
        assert counts == {
            "auth_db_writes": 0,
            "upgrade": 0,
            "seed": 0,
            "auth_current": 0,
            "admin_current": 0,
            "admin_auth_connects": 3,
        }


def test_agent_settings_cache_hits_and_invalidates_on_mutations(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from cryptography.fernet import Fernet

    monkeypatch.setenv("TUANTUAN_DEPLOYMENT_MODE", "hosted")
    monkeypatch.setenv("TUANTUAN_SECRET_BACKEND", "encrypted")
    monkeypatch.setenv("TUANTUAN_SECRET_MASTER_KEY", Fernet.generate_key().decode("ascii"))
    path = tmp_path / "settings.db"
    db.init_db(path)

    settings.save_agent_settings({
        "model_base_url": "https://example.test/v1",
        "model_protocol": "openai",
        "api_key": "synthetic-secret-key",
        "model_name": "gpt-4o-mini",
    }, db_path=path)

    initial = settings.get_agent_settings(path)
    assert initial["model_name"] == "gpt-4o-mini"

    connect_calls = 0
    preview_calls = 0
    orig_connect = model_catalog.connect
    orig_preview = model_catalog._secret_preview

    def tracked_connect(target=None):
        nonlocal connect_calls
        connect_calls += 1
        return orig_connect(target)

    def tracked_preview(*args, **kwargs):
        nonlocal preview_calls
        preview_calls += 1
        return orig_preview(*args, **kwargs)

    monkeypatch.setattr(model_catalog, "connect", tracked_connect)
    monkeypatch.setattr(model_catalog, "_secret_preview", tracked_preview)

    # Tier 1 命中：连续读取不打开任何 SQLite 连接。
    assert settings.get_agent_settings(path)["model_name"] == "gpt-4o-mini"
    assert connect_calls == 0
    assert preview_calls == 0

    # 无关表写入不应推进 settings 域版本号，继续保持 Tier 1 内存命中。
    with db.connect(path) as conn:
        conn.execute("INSERT INTO conversations (title) VALUES ('无关写入')")
    assert settings.get_agent_settings(path)["model_name"] == "gpt-4o-mini"
    assert connect_calls == 0
    assert preview_calls == 0

    # 通过服务保存与直接 SQL 修改均应立即生效。
    saved = settings.save_agent_settings({"display_name": "新团团"}, path)
    assert saved["display_name"] == "新团团"
    assert settings.get_agent_settings(path)["display_name"] == "新团团"

    with db.connect(path) as conn:
        conn.execute("UPDATE agent_settings SET response_style = 'detailed' WHERE id = 1")
    assert settings.get_agent_settings(path)["response_style"] == "detailed"


def test_db_domain_version_isolates_unrelated_writes_and_temp_tables(tmp_path: Path) -> None:
    path = tmp_path / "domain_versions.db"
    db.init_db(path)

    mem_v0 = db.db_domain_version("memory", path)
    set_v0 = db.db_domain_version("settings", path)
    lib_v0 = db.db_domain_version("library", path)

    with db.connect(path) as conn:
        conn.execute("INSERT INTO conversations (title) VALUES ('闲聊记录')")
        conn.execute("CREATE TEMP TABLE tmp_filter (id INTEGER)")
        conn.execute("INSERT INTO tmp_filter (id) VALUES (1)")
    assert db.db_domain_version("memory", path) == mem_v0
    assert db.db_domain_version("settings", path) == set_v0
    assert db.db_domain_version("library", path) == lib_v0

    with db.connect(path) as conn:
        conn.execute("UPDATE memory_rules SET enabled = 1 WHERE 1 = 0")
        conn.execute("INSERT INTO memory_rules (rule, enabled) VALUES ('简洁回复', 1)")
    assert db.db_domain_version("memory", path) == mem_v0 + 1
    assert db.db_domain_version("settings", path) == set_v0
    assert db.db_domain_version("library", path) == lib_v0

    db.invalidate_db_cache(path)
    assert db.db_domain_version("memory", path) == mem_v0 + 2
    assert db.db_domain_version("settings", path) == set_v0 + 1
    assert db.db_domain_version("library", path) == lib_v0 + 1


def test_await_with_cancellation_uses_event_without_polling(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = tmp_path / "cancel.db"
    db.init_db(path)
    with db.connect(path) as conn:
        conversation_id = conn.execute("INSERT INTO conversations (title) VALUES ('取消测试')").lastrowid
    store = AgentRunStore(path)
    store.start_run("run-event-1", conversation_id=conversation_id, task_id=None, user_content="hello")

    check_count = 0
    orig_check = store.is_cancel_requested

    def counting_check(run_id: str) -> bool:
        nonlocal check_count
        check_count += 1
        return orig_check(run_id)

    monkeypatch.setattr(store, "is_cancel_requested", counting_check)

    async def scenario() -> None:
        started = asyncio.Event()

        async def long_op() -> str:
            started.set()
            await asyncio.sleep(5)
            return "done"

        async def cancel_soon() -> None:
            await started.wait()
            await asyncio.sleep(0.05)
            assert store.request_cancel("run-event-1") is True

        canceller = asyncio.create_task(cancel_soon())
        with pytest.raises(RunCancellationRequested):
            await await_with_cancellation(long_op(), store, "run-event-1")
        await canceller

    asyncio.run(scenario())
    assert check_count == 1


def test_conversation_list_batches_project_contexts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "projects.db"
    db.init_db(path)
    with db.connect(path) as conn:
        conn.execute("INSERT INTO projects(id, name) VALUES ('p', '项目')")
        conn.executemany("INSERT INTO conversations(id) VALUES (?)", [(i,) for i in range(100, 121)])
        conn.executemany("INSERT INTO conversation_project_scopes VALUES (?, 'p')", [(i,) for i in range(100, 120)])
        conn.executemany(
            "INSERT INTO library_sources(id, title, content_hash, enabled) VALUES (?, ?, ?, ?)",
            [(1, '甲', 'a', 1), (2, '乙', 'b', 1), (3, '已停用', 'c', 0), (4, '已解绑', 'd', 1)],
        )
        conn.executemany("INSERT INTO project_items(project_id, kind, source_id) VALUES ('p', 'library', ?)",
                         [('1',), ('2',), ('3',)])
        conn.executemany("INSERT INTO conversation_project_sources VALUES (?, ?)",
                         [(100, 2), (100, 1), (101, 2), (102, 3), (102, 4)])

    queries = []

    @contextmanager
    def traced_connection(db_path):
        with db.connect(db_path) as conn:
            conn.set_trace_callback(queries.append)
            yield conn

    monkeypatch.setattr(conversations, 'connect', traced_connection)
    items = {item['id']: item for item in conversations.list_conversations(path)}
    assert items[100]['project_context'] == {
        'id': 'p', 'name': '项目', 'sources': [{'id': 1, 'title': '甲'}, {'id': 2, 'title': '乙'}],
    }
    assert items[101]['project_context']['sources'] == [{'id': 2, 'title': '乙'}]
    assert items[102]['project_context']['sources'] == items[103]['project_context']['sources'] == []
    assert 'project_context' not in items[120]
    assert sum(sql.lstrip().upper().startswith('SELECT') for sql in queries) == 2


def test_hot_indexes_exist_and_list_queries_omit_large_fields(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "tuantuan.db")
    auth.init_auth_db()
    root = ensure_workspace(1)
    workspace_db = root / "tuantuan.db"

    with sqlite3.connect(workspace_db) as conn:
        workspace_indexes = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'index'")
        }
    assert {
        "idx_background_jobs_claim",
        "idx_background_jobs_created",
        "idx_background_jobs_lease",
        "idx_background_jobs_kind_created",
        "idx_studio_tasks_conversation",
        "idx_conversations_updated",
        "idx_model_service_events_run_status",
        "idx_model_service_events_profile_created",
        "idx_agent_tool_calls_created_at",
        "idx_library_evidence_source",
        "idx_authored_documents_conversation",
    } <= workspace_indexes

    with sqlite3.connect(tmp_path / "auth.db") as conn:
        auth_indexes = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'index'")
        }
    assert {"idx_auth_sessions_expires", "idx_auth_login_attempts_window"} <= auth_indexes

    with use_workspace(1, root):
        store = AttachmentStore(local_root=root / "objects")
        conversation = create_conversation("裁剪测试")
        attachment = create_attachment(
            conversation["id"],
            "document",
            "notes.txt",
            "第一段正文内容\n第二段正文内容".encode("utf-8"),
            store=store,
        )
        parse_attachment(attachment["id"], store=store)
        listed = list_attachments(conversation["id"])
        assert len(listed) == 1
        assert "parsed_text" not in listed[0]
        assert "redacted_text" not in listed[0]
        detail = get_attachment(attachment["id"])
        assert detail is not None and "第一段正文内容" in detail["parsed_text"]

        s1 = create_text_source(title="资料一", content="正文一" * 100)
        s2 = create_text_source(title="资料二", content="正文二" * 100)
        s3 = create_text_source(title="资料三", content="正文三" * 100)
        top_two = list_sources(limit=2)
        assert [item["id"] for item in top_two] == [s3["id"], s2["id"]]
        assert "content" not in top_two[0]
        assert [item["id"] for item in list_sources(query="正文一")] == [s1["id"]]

        # 对话消息超过上下文窗口(默认 12)后，refresh_conversation_summary 只归纳超出部分。
        for index in range(14):
            role = "user" if index % 2 == 0 else "assistant"
            save_chat_message(role, f"消息-{index:02d}", conversation_id=conversation["id"])
        refresh_conversation_summary(conversation["id"])
        with db.connect() as conn:
            summary = conn.execute(
                "SELECT summary FROM conversations WHERE id = ?",
                (conversation["id"],),
            ).fetchone()["summary"]
        assert "消息-00" in summary
        assert "消息-01" in summary
        assert "消息-13" not in summary

        repo = JobRepository()
        ctx = ExtensionContext.current()
        repo.enqueue("document.review", {"title": "任务A"}, {"kind": "document.review"}, ctx, "k1")
        claimed = repo.claim(ctx)
        assert claimed is not None
        briefs = repo.list_briefs_by_status(ctx, "running", limit=5)
        assert len(briefs) == 1
        assert briefs[0]["id"] == claimed["id"]
        assert briefs[0]["request"] == {"title": "任务A"}
