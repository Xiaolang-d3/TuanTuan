from __future__ import annotations

import json
import sqlite3
import threading
import time
from types import SimpleNamespace
from unittest.mock import patch

import app.attachments.service as attachments_module
import app.chat.execution as execution_module
from api_client import create_authenticated_client
from app import db
from app.agent.run_store import AgentRunStore
from app.chat.contracts import ChatMessageIn
from app.chat.conversations import create_conversation, list_conversations
from app.chat.execution import _active_run_hubs, _prepare_run
from app.chat.run_event_log import append_run_events, has_run_events, prune_run_events, read_run_events
from app.chat.service import save_chat_message
from app.db import DB_SCHEMA_VERSION, connect, init_db
from app.domain import AgentRunResult
from app.library.project_scope import project_contexts_for_conversations
from app.main import app


def test_v52_upgrade_backfills_fts5_and_creates_run_events(tmp_path) -> None:
    path = tmp_path / "tuantuan.db"
    init_db(path)
    conv = create_conversation("设计方案", path)
    with connect(path) as conn:
        cursor = conn.execute(
            "INSERT INTO chat_messages (conversation_id, role, content, payload_json) VALUES (?, 'assistant', ?, '{}')",
            (conv["id"], "这里是一份完整的作品页面参考建议。"),
        )
        msg_id = int(cursor.lastrowid)
        conn.execute("DROP TRIGGER IF EXISTS chat_messages_fts_ai")
        conn.execute("DROP TRIGGER IF EXISTS chat_messages_fts_ad")
        conn.execute("DROP TRIGGER IF EXISTS chat_messages_fts_au")
        conn.execute("DROP TABLE IF EXISTS chat_messages_fts")
        conn.execute("DROP TABLE IF EXISTS agent_run_events")
        conn.execute("UPDATE schema_migrations SET version = 52, name = 'model_profile_soft_delete'")

    init_db(path)

    assert (tmp_path / f".upgrade-backups/before-schema-v{DB_SCHEMA_VERSION}/tuantuan.db").is_file()
    with sqlite3.connect(path) as conn:
        assert conn.execute("SELECT MAX(version) FROM schema_migrations").fetchone()[0] == DB_SCHEMA_VERSION
        tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"chat_messages_fts", "agent_run_events"} <= tables

    hits = list_conversations(path, query="作品页")
    assert len(hits) == 1
    assert hits[0]["id"] == conv["id"]
    assert hits[0]["match_message_id"] == msg_id
    assert "作品页面参考" in hits[0]["match_snippet"]


def test_fts_search_triggers_short_queries_and_batch_project_contexts(tmp_path) -> None:
    path = tmp_path / "search.db"
    init_db(path)
    c1 = create_conversation("会话一", path)["id"]
    c2 = create_conversation("会话二", path)["id"]
    with connect(path) as conn:
        conn.execute("INSERT INTO projects (id, name) VALUES ('proj-a', '项目 A')")
        conn.execute("INSERT INTO library_sources (id, title, content_hash, content, enabled, parse_status, metadata_json) VALUES (1, '有效资料', 'h1', 'body', 1, 'ready', '{}')")
        conn.execute("INSERT INTO library_sources (id, title, content_hash, content, enabled, parse_status, metadata_json) VALUES (2, '废纸篓资料', 'h2', 'body', 1, 'ready', '{\"organization\":{\"trashed_at\":\"2026-01-01\"}}')")
        conn.execute("INSERT INTO project_items (project_id, kind, source_id) VALUES ('proj-a', 'library', '1'), ('proj-a', 'library', '2')")
        conn.execute("INSERT INTO conversation_project_scopes (conversation_id, project_id) VALUES (?, 'proj-a')", (c1,))
        conn.execute("INSERT INTO conversation_project_sources (conversation_id, source_id) VALUES (?, 1), (?, 2)", (c1, c1))

        m1 = int(conn.execute("INSERT INTO chat_messages (conversation_id, role, content, payload_json) VALUES (?, 'user', '深入讨论 React Hooks 性能调优方案', '{}')", (c1,)).lastrowid)
        m2 = int(conn.execute("INSERT INTO chat_messages (conversation_id, role, content, payload_json) VALUES (?, 'assistant', '新增作品目录与导航细节', '{}')", (c2,)).lastrowid)

        contexts = project_contexts_for_conversations(conn, [c1, c2])
        assert contexts == {c1: {"id": "proj-a", "name": "项目 A", "sources": [{"id": 1, "title": "有效资料"}]}}

    assert [item["id"] for item in list_conversations(path, query="react hooks")] == [c1]
    assert list_conversations(path, query="react hooks")[0]["match_message_id"] == m1
    assert [item["id"] for item in list_conversations(path, query="作品")] == [c2]
    assert list_conversations(path, query="作品")[0]["match_message_id"] == m2

    # Verify update & delete FTS5 triggers stay synchronized.
    with connect(path) as conn:
        conn.execute("UPDATE chat_messages SET content = '已改为 Vue 状态管理方案' WHERE id = ?", (m1,))
    assert list_conversations(path, query="react hooks") == []
    assert [item["id"] for item in list_conversations(path, query="vue 状态")] == [c1]

    with connect(path) as conn:
        conn.execute("DELETE FROM chat_messages WHERE id = ?", (m1,))
    assert list_conversations(path, query="vue 状态") == []


def test_list_chat_messages_around_id_contiguous_window_and_fallback(tmp_path) -> None:
    original = db.DB_PATH
    db.DB_PATH = tmp_path / "around.db"
    try:
        init_db(db.DB_PATH)
        with create_authenticated_client(app) as client:
            conv = client.post("/conversations", json={"title": "跳转测试"}).json()
            ids = [
                save_chat_message("user" if i % 2 == 0 else "assistant", f"第 {i + 1} 条消息", {}, conversation_id=conv["id"])["id"]
                for i in range(20)
            ]
            target_id = ids[12]  # 1-indexed #13; expects 10 older (#3..#12) + #13..#20 = 18 messages

            page = client.get(
                "/chat/messages",
                params={"conversation_id": conv["id"], "paged": 1, "limit": 5, "around_id": target_id},
            )
            assert page.status_code == 200
            body = page.json()
            assert [item["id"] for item in body["messages"]] == ids[2:]
            assert body["has_more"] is True
            assert body["next_before_id"] == ids[2]
            assert body["remaining_count"] == 2

            fallback = client.get(
                "/chat/messages",
                params={"conversation_id": conv["id"], "paged": 1, "limit": 5, "around_id": 999999},
            )
            assert fallback.status_code == 200
            assert [item["id"] for item in fallback.json()["messages"]] == ids[-5:]
    finally:
        db.DB_PATH = original


def test_stream_run_events_replays_and_tails_persisted_sqlite_events(tmp_path) -> None:
    original = db.DB_PATH
    db.DB_PATH = tmp_path / "events.db"
    _active_run_hubs.clear()
    try:
        init_db(db.DB_PATH)
        with create_authenticated_client(app) as client:
            conv = client.post("/conversations", json={"title": "跨进程续接"}).json()
            run_id = "persisted-run-1"
            AgentRunStore().start_run(run_id, conversation_id=conv["id"], task_id=None, user_content="继续")
            user_msg = save_chat_message("user", "继续", {}, conversation_id=conv["id"])
            assistant_msg = save_chat_message("assistant", "跨进程完成", {}, conversation_id=conv["id"])

            append_run_events(None, run_id, [
                (1, "run_started", {"user_message": user_msg}),
                (2, "text_delta", {"delta": "片段一"}),
            ])
            assert has_run_events(None, run_id)

            # Empty in-memory hubs; append final events shortly after stream starts.
            def finish_later() -> None:
                time.sleep(0.15)
                append_run_events(None, run_id, [
                    (3, "text_delta", {"delta": "片段二"}),
                    (4, "completed", {"user_message": user_msg, "assistant_message": {**assistant_msg, "payload": {"agent": {"status": "done", "events": []}}}}),
                ])

            thread = threading.Thread(target=finish_later, daemon=True)
            thread.start()
            with client.stream("GET", f"/agent/runs/{run_id}/events", params={"after_seq": 1}) as response:
                assert response.status_code == 200
                frames = [json.loads(line.removeprefix("data: ")) for line in response.iter_lines() if line.startswith("data: ")]
            thread.join(timeout=3)

            deltas = [frame["delta"] for frame in frames if frame.get("type") == "TEXT_MESSAGE_CONTENT"]
            assert deltas == ["片段一", "片段二"]
            assert any(frame.get("type") == "RUN_FINISHED" for frame in frames)

            # A non-active run without persisted events stays 404.
            empty_run_id = "empty-completed-run"
            AgentRunStore().start_run(empty_run_id, conversation_id=conv["id"], task_id=None, user_content="空")
            with connect(None) as conn:
                conn.execute("UPDATE agent_execution_runs SET status = 'completed' WHERE run_id = ?", (empty_run_id,))
            assert client.get(f"/agent/runs/{empty_run_id}/events").status_code == 404

            # Prune keeps recent runs within limit and removes older excess runs.
            for idx in range(5):
                append_run_events(None, f"old-{idx}", [(1, "completed", {})])
            prune_run_events(None, max_runs=2)
            assert read_run_events(None, run_id)
    finally:
        _active_run_hubs.clear()
        db.DB_PATH = original


def test_parallel_prepare_run_with_document_attachment(tmp_path) -> None:
    original = db.DB_PATH
    db.DB_PATH = tmp_path / "parallel_prep.db"
    try:
        init_db(db.DB_PATH)
        conv = create_conversation("并行附件准备", db.DB_PATH)
        with patch.object(attachments_module, "get_attachment_store", return_value=attachments_module.AttachmentStore(local_root=tmp_path / "att")):
            attachment = attachments_module.create_attachment(conv["id"], "document", "notes.txt", b"Parallel attachment context body.")
            attachments_module.parse_attachment(attachment["id"], mode="fast", db_path=db.DB_PATH)
            fake_runtime = SimpleNamespace(model_selection={"profile_id": "test-p", "connection_id": "test-c", "profile_revision": 1, "connection_revision": 1, "model_name": "test-m"})
            payload = ChatMessageIn(content="总结附件", conversation_id=conv["id"], attachment_ids=[attachment["id"]])
            with (
                patch.object(execution_module, "require_configured_runtime", return_value=fake_runtime) as mock_runtime,
                patch.object(execution_module, "resolve_kernel_runtime", return_value=object()),
            ):
                context = _prepare_run(payload, "parallel-run-1", False)
            mock_runtime.assert_called_once()
            assert "Parallel attachment context body." in context.messages.agent_input
    finally:
        db.DB_PATH = original


def test_stream_run_events_replays_more_than_1000_persisted_events(tmp_path) -> None:
    original = db.DB_PATH
    db.DB_PATH = tmp_path / "events_long.db"
    _active_run_hubs.clear()
    try:
        init_db(db.DB_PATH)
        with create_authenticated_client(app) as client:
            conv = client.post("/conversations", json={"title": "长事件重放"}).json()
            run_id = "persisted-long-1"
            AgentRunStore().start_run(run_id, conversation_id=conv["id"], task_id=None, user_content="长回复")
            user_msg = save_chat_message("user", "长回复", {}, conversation_id=conv["id"])
            assistant_msg = save_chat_message("assistant", "x" * 1205, {}, conversation_id=conv["id"])
            AgentRunStore().finish(run_id, AgentRunResult(status="done", assistant_message_id=assistant_msg["id"], content="x" * 1205, provider="local", platform="local", rounds=1))

            entries = [(1, "run_started", {"user_message": user_msg})]
            entries.extend((seq, "text_delta", {"delta": "x"}) for seq in range(2, 1207))
            entries.append((1207, "completed", {
                "user_message": user_msg,
                "assistant_message": {**assistant_msg, "payload": {"agent": {"status": "done", "events": []}}},
            }))
            append_run_events(None, run_id, entries)

            with client.stream("GET", f"/agent/runs/{run_id}/events", params={"after_seq": 0}) as response:
                assert response.status_code == 200
                frames = [json.loads(line.removeprefix("data: ")) for line in response.iter_lines() if line.startswith("data: ")]

            deltas = [frame["delta"] for frame in frames if frame.get("type") == "TEXT_MESSAGE_CONTENT"]
            assert len(deltas) == 1205
            assert any(frame.get("type") == "RUN_FINISHED" for frame in frames)
    finally:
        _active_run_hubs.clear()
        db.DB_PATH = original


def test_stream_run_events_waits_for_completed_event_after_status_commit(tmp_path) -> None:
    original = db.DB_PATH
    db.DB_PATH = tmp_path / "events_race.db"
    _active_run_hubs.clear()
    try:
        init_db(db.DB_PATH)
        with create_authenticated_client(app) as client:
            conv = client.post("/conversations", json={"title": "终态落盘竞态"}).json()
            run_id = "persisted-race-1"
            AgentRunStore().start_run(run_id, conversation_id=conv["id"], task_id=None, user_content="竞态")
            user_msg = save_chat_message("user", "竞态", {}, conversation_id=conv["id"])
            assistant_msg = save_chat_message("assistant", "完整回答", {}, conversation_id=conv["id"])
            append_run_events(None, run_id, [
                (1, "run_started", {"user_message": user_msg}),
                (2, "text_delta", {"delta": "完整回答"}),
            ])

            def commit_status_then_event() -> None:
                time.sleep(0.1)
                with connect(None) as conn:
                    conn.execute("UPDATE agent_execution_runs SET status = 'completed' WHERE run_id = ?", (run_id,))
                time.sleep(0.15)
                append_run_events(None, run_id, [
                    (3, "completed", {
                        "user_message": user_msg,
                        "assistant_message": {**assistant_msg, "payload": {"agent": {"status": "done", "events": []}}},
                    }),
                ])

            thread = threading.Thread(target=commit_status_then_event, daemon=True)
            thread.start()
            with client.stream("GET", f"/agent/runs/{run_id}/events", params={"after_seq": 1}) as response:
                assert response.status_code == 200
                frames = [json.loads(line.removeprefix("data: ")) for line in response.iter_lines() if line.startswith("data: ")]
            thread.join(timeout=3)

            assert any(frame.get("type") == "STATE_SNAPSHOT" for frame in frames)
            assert any(frame.get("type") == "RUN_FINISHED" for frame in frames)
    finally:
        _active_run_hubs.clear()
        db.DB_PATH = original


def test_stream_run_events_resume_skips_duplicate_text_start_and_honors_text_reset(tmp_path) -> None:
    original = db.DB_PATH
    db.DB_PATH = tmp_path / "events_resume_text.db"
    _active_run_hubs.clear()
    try:
        init_db(db.DB_PATH)
        with create_authenticated_client(app) as client:
            conv = client.post("/conversations", json={"title": "续接正文起点"}).json()
            run_id = "persisted-text-1"
            AgentRunStore().start_run(run_id, conversation_id=conv["id"], task_id=None, user_content="续接")
            user_msg = save_chat_message("user", "续接", {}, conversation_id=conv["id"])
            assistant_msg = save_chat_message("assistant", "新段", {}, conversation_id=conv["id"])
            with connect(None) as conn:
                conn.execute("UPDATE agent_execution_runs SET status = 'completed' WHERE run_id = ?", (run_id,))
            append_run_events(None, run_id, [
                (1, "run_started", {"user_message": user_msg}),
                (2, "text_delta", {"delta": "前段"}),
                (3, "text_delta", {"delta": "后段"}),
                (4, "text_reset", {}),
                (5, "text_delta", {"delta": "新段"}),
                (6, "completed", {
                    "user_message": user_msg,
                    "assistant_message": {**assistant_msg, "payload": {"agent": {"status": "done", "events": []}}},
                }),
            ])

            with client.stream("GET", f"/agent/runs/{run_id}/events", params={"after_seq": 2}) as response:
                assert response.status_code == 200
                frames = [json.loads(line.removeprefix("data: ")) for line in response.iter_lines() if line.startswith("data: ")]

            types = [frame.get("type") for frame in frames]
            assert types[:4] == [
                "TEXT_MESSAGE_CONTENT",
                "TEXT_MESSAGE_END",
                "TEXT_MESSAGE_START",
                "TEXT_MESSAGE_CONTENT",
            ]
            assert frames[0]["delta"] == "后段"
            assert frames[3]["delta"] == "新段"
    finally:
        _active_run_hubs.clear()
        db.DB_PATH = original
