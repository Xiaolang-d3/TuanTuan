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


def test_video_records_are_private_and_link_to_the_same_task_across_views(accounts):
    owner, other, _ = accounts
    user_id = owner.get("/auth/me").json()["user"]["id"]
    with use_workspace(user_id), db.connect() as conn:
        conn.executemany(
            "INSERT INTO video_studio_tasks (id, request_hash, mode, prompt, profile_id, status, upstream_job_id, thumbnail_path) "
            "VALUES (?, '', 'text_to_video', ?, 'private-model', ?, ?, ?)",
            [("clip", "Aurora 海岸", "done", "", "private-path"), ("orphan", "雪山", "running", "", ""),
             ("pending", "星空", "queued", "private-upstream", "")],
        )
    records = owner.get("/creation-records?kind=video").json()["items"]
    assert owner.get("/creation-records").json()["items"] == records
    assert other.get("/creation-records?kind=video").json()["items"] == []
    assert {r["id"]: r["status"] for r in records} == {"clip": "done", "orphan": "uncertain", "pending": "queued"}
    clip = next(r for r in records if r["id"] == "clip")
    assert (clip["kind"], clip["title"], clip["thumbnail_asset_id"]) == ("video", "Aurora 海岸", "clip")
    search = owner.get("/search?q=aurora&kind=video")
    hit, = search.json()["items"]
    assert (hit["kind"], hit["id"]) == ("video", "clip")
    assert owner.get("/search?q=aurora").json()["items"] == [hit]
    assert other.get("/search?q=aurora").json()["items"] == []
    assert owner.get("/search?q=雪山").json()["items"][0]["status"] == "uncertain"
    tasks = owner.get("/task-center")
    items = tasks.json()["items"]
    assert {t["id"]: t["status"] for t in items} == {"clip": "completed", "orphan": "outcome_unknown", "pending": "queued"}
    assert all(t["source"] == {"kind": "video", "id": t["id"]} and t["title"] == "视频生成" for t in items)
    for response in (tasks, search):
        assert "Aurora" not in response.text and "private-" not in response.text

    project = owner.post("/projects", json={"name": "短片"}).json()
    path = f"/projects/{project['id']}"
    payload = {"kind": "video", "source_id": "clip"}
    assert owner.post(path + "/items", json={**payload, "kind": "presentation"}).status_code == 404
    assert owner.post(path + "/items", json=payload).status_code == 201
    assert owner.get(path).json()["items"] == [{**payload, "title": clip["title"], "conversation_id": None}]
    with use_workspace(user_id), db.connect() as conn:
        conn.execute("INSERT INTO work_item_states(work_key, custom_title) VALUES ('video_task:clip', '短片新名')")
    assert owner.get("/search?q=短片新名").json()["items"][0]["title"] == "短片新名"
    assert owner.get(path).json()["items"][0]["title"] == "短片新名"
    with use_workspace(user_id), db.connect() as conn:
        conn.execute("UPDATE work_item_states SET trashed_at=CURRENT_TIMESTAMP WHERE work_key='video_task:clip'")
    assert owner.get("/search?q=aurora").json()["items"] == []
    assert owner.get(path).json()["items"] == []
    with use_workspace(user_id), db.connect() as conn:
        conn.execute("UPDATE work_item_states SET trashed_at=NULL WHERE work_key='video_task:clip'")
    assert owner.delete(path + "/items/video/clip").status_code == 204
    assert owner.get(path).json()["items"] == []
    assert owner.get("/creation-records?kind=video").json()["items"] == records
