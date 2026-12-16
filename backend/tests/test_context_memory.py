"""回答上下文中的记忆修改只影响当前工作区，并刷新下一轮检索。"""

import pytest

from api_client import create_authenticated_client, register_authenticated_client
from app import db, workspace
from app.agent.memory.context import memory_context_messages
from app.jobs.worker import JobWorkerManager
from app.knowledge import reset_embedder
from app.main import app


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "accounts.db")
    monkeypatch.setattr(JobWorkerManager, "start", lambda self: None)
    monkeypatch.setenv("EMBEDDING_BACKEND", "hash")
    reset_embedder()
    with create_authenticated_client(app) as owner:
        yield owner
    reset_embedder()


def test_patch_and_delete_refresh_context(client):
    created = client.post("/memory/items", json={"kind": "preference", "summary": "喜欢步行"}).json()
    path = f"/memory/items/{created['id']}"
    with workspace.use_workspace(workspace.list_user_ids()[0]):
        assert memory_context_messages("步行")[0].memory_ids == [created["id"]]
        updated = client.patch(path, json={"summary": "  改乘地铁  "})
        assert updated.status_code == 200
        assert updated.json() == {**created, "summary": "改乘地铁", "updated_at": updated.json()["updated_at"]}
        assert memory_context_messages("步行") == []
        assert memory_context_messages("地铁")[0].memory_ids == [created["id"]]
        assert memory_context_messages("地铁", excluded_memories=(created["id"],)) == []
        assert client.delete(path).json() == {"deleted": True}
        assert memory_context_messages("地铁") == []
        assert client.patch(path, json={"summary": "改乘公交"}).status_code == 404


def test_invalid_edit_keeps_original(client):
    item = client.post("/memory/items", json={"kind": "fact", "summary": "原文"}).json()
    path = f"/memory/items/{item['id']}"
    assert client.patch(path, json={"summary": "   "}).status_code == 400
    for payload in ({}, {"summary": None}, {"summary": "字" * 501}):
        assert client.patch(path, json=payload).status_code == 422
    assert client.get("/memory/items").json() == [item]


def test_other_workspace_cannot_edit_or_delete(client):
    item = client.post("/memory/items", json={"kind": "fact", "summary": "原文"}).json()
    path = f"/memory/items/{item['id']}"
    with register_authenticated_client(app, "another@example.test") as other:
        assert other.patch(path, json={"summary": "修改"}).status_code == 404
        assert other.delete(path).status_code == 404
    assert client.get("/memory/items").json() == [item]
