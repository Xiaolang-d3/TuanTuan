from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from api_client import register_authenticated_client
from app import db
from app.jobs.worker import JobWorkerManager
from app.workspace import use_workspace


@pytest.fixture
def accounts(tmp_path, monkeypatch):
    from app.main import app

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "tuantuan.db")
    monkeypatch.setattr(JobWorkerManager, "start", lambda self: None)
    with register_authenticated_client(app, "creation-owner@example.test") as owner, \
         register_authenticated_client(app, "creation-other@example.test") as other:
        yield owner, other, app


def test_records_join_sources_with_stable_pages_and_safe_fields(accounts):
    owner, other, app = accounts
    user_id = owner.get("/auth/me").json()["user"]["id"]
    with use_workspace(user_id), db.connect() as conn:
        conn.executemany(
            "INSERT INTO conversations (id, title, updated_at) VALUES (?, ?, '2026-01-01 00:00:00')",
            [(101, "有内容的对话"), (102, "图片来源会话"), (103, "空草稿")],
        )
        conn.executemany(
            "INSERT INTO chat_messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', 'private-body', '2026-01-02 00:00:00')",
            [(901, 101), (902, 102)],
        )
        conn.executemany(
            "INSERT INTO image_studio_tasks (id, conversation_id, request_hash, prompt, status, error, created_at) "
            "VALUES (?, 102, '', '图片提示词', ?, 'private-upstream-error', '2026-01-03 00:00:00.125')",
            [("orphan", "running"), ("removed-image", "done")],
        )
        conn.executemany(
            "INSERT INTO background_jobs (id, kind, idempotency_key, request_hash, request_json, snapshot_json, status, updated_at) "
            "VALUES (?, ?, ?, '', ?, '{}', 'succeeded', '2026-01-05 00:00:00')",
            [("deck", "ppt.generate", "ppt-key", '{"topic":"PPT 主题","conversation_id":101,"api_key":"private-key"}'),
             ("other", "document.review", "review-key", "{}")],
        )
    assert TestClient(app).get("/creation-records").status_code == 401
    assert other.get("/creation-records").json() == {"items": [], "has_more": False}
    first = owner.get("/creation-records", params={"limit": 2})
    assert first.status_code == 200, first.text
    assert first.headers["Cache-Control"] == "no-store"
    assert "private-" not in first.text
    assert first.json()["has_more"] is True
    assert [(row["kind"], row["id"], row["title"]) for row in first.json()["items"]] == [
        ("presentation", "deck", "PPT 主题"), ("image", "orphan", "图片提示词"),
    ]
    second = owner.get("/creation-records", params={"limit": 2, "offset": 2}).json()
    assert second == {"items": [
        {"kind": "chat", "id": "101", "title": "有内容的对话", "updated_at": "2026-01-02T00:00:00.000Z", "conversation_id": 101, "status": "active", "thumbnail_asset_id": None},
    ], "has_more": False}
    image_record = first.json()["items"][1]
    assert owner.get("/creation-records", params={"kind": "image"}).json()["items"] == [image_record]
    with use_workspace(user_id), db.connect() as conn:
        conn.execute("INSERT INTO chat_image_operations (id, conversation_id) VALUES ('orphan', 102)")
        conn.executemany(
            "INSERT INTO chat_image_assets (id, operation_id, conversation_id, provider_item_id, stored_path, metadata_json) "
            "VALUES (?, 'orphan', 102, ?, 'private-path', '{}')",
            [("first-preview", "2"), ("second-preview", "1")],
        )
    result = owner.get("/creation-records", params={"kind": "image"})
    assert result.json()["items"] == [{**image_record, "status": "done", "thumbnail_asset_id": "first-preview"}]
    assert "private-path" not in result.text
    assert other.get("/creation-records").json() == {"items": [], "has_more": False}
    for params in ({"kind": "audio"}, {"kind": "document"}, {"limit": 51}, {"offset": -1}):
        assert owner.get("/creation-records", params=params).status_code == 422


def test_video_job_is_private_and_links_to_the_same_source_across_views(accounts):
    owner, other, _ = accounts
    user_id = owner.get("/auth/me").json()["user"]["id"]
    with use_workspace(user_id), db.connect() as conn:
        conn.execute(
            "INSERT INTO background_jobs (id, kind, idempotency_key, request_hash, request_json, snapshot_json, status) "
            "VALUES ('clip', 'video.generate', 'clip-key', '', ?, '{}', 'succeeded')",
            ('{"prompt":"Aurora 海岸","profile_id":"private-model"}',),
        )
    record, = owner.get("/creation-records?kind=video").json()["items"]
    assert (record["id"], record["kind"], record["title"], record["status"]) == ("clip", "video", "Aurora 海岸", "succeeded")
    assert owner.get("/creation-records").json()["items"] == [record]
    assert other.get("/creation-records?kind=video").json()["items"] == []
    search = owner.get("/search?q=aurora&kind=video")
    hit, = search.json()["items"]
    assert (hit["kind"], hit["id"]) == ("video", "clip")
    assert owner.get("/search?q=aurora").json()["items"] == [hit]
    assert other.get("/search?q=aurora").json()["items"] == []
    tasks = owner.get("/task-center")
    task, = tasks.json()["items"]
    assert task["source"] == {"kind": "video", "id": "clip"}
    assert (task["title"], task["status"]) == ("视频生成", "completed")
    for response in (tasks, search):
        assert "Aurora" not in response.text and "private-model" not in response.text

    project = owner.post("/projects", json={"name": "短片"}).json()
    path = f"/projects/{project['id']}"
    payload = {"kind": "video", "source_id": "clip"}
    assert owner.post(path + "/items", json={**payload, "kind": "presentation"}).status_code == 404
    assert owner.post(path + "/items", json=payload).status_code == 201
    assert owner.get(path).json()["items"] == [{**payload, "title": record["title"], "conversation_id": None}]
    assert owner.delete(path + "/items/video/clip").status_code == 204
    assert owner.get(path).json()["items"] == []
    assert owner.get("/creation-records?kind=video").json()["items"] == [record]
