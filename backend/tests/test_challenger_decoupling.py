from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from io import BytesIO

import pytest
from PIL import Image

from app import db
from app.attachments.service import AttachmentStore
from app.db import connect, init_db
from app.library.attachments import save_attachment_to_library
from app.main import app
from app.workspace import use_workspace
from api_client import create_authenticated_client


def _image_bytes(fmt: str = "PNG") -> bytes:
    buffer = BytesIO()
    Image.new("RGB", (16, 16), "white").save(buffer, format=fmt)
    return buffer.getvalue()


@pytest.fixture
def challenger_client(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "accounts.db")
    init_db()
    store = AttachmentStore(local_root=tmp_path / "attachments")
    monkeypatch.setattr("app.attachments.service.get_attachment_store", lambda: store)
    with create_authenticated_client(app) as client:
        yield client, store


def test_patch_clearing_content_while_enabled_rejected_and_preserves_index(challenger_client):
    client, _ = challenger_client
    doc = client.post(
        "/library/sources",
        json={"title": "有效文档", "content": "不可清空的知识正文", "enabled": True},
    ).json()["source"]
    assert client.patch(f"/library/sources/{doc['id']}", json={"content": "   "}).status_code == 422
    hits = client.get("/library/knowledge/search", params={"q": "不可清空"}).json()
    assert len(hits["chunks"]) == 1

    img = client.post(
        "/library/sources/import",
        files={"files": ("chart.png", _image_bytes("PNG"), "image/png")},
        data={"enabled": "false"},
    ).json()["results"][0]["source"]
    client.patch(
        f"/library/sources/{img['id']}",
        json={"content": "图片说明：核心指标趋势", "enabled": True},
    ).raise_for_status()
    cleared = client.patch(f"/library/sources/{img['id']}", json={"content": " \n\t "})
    assert cleared.status_code == 422
    assert "请先提取图片文字或补充文字说明后再加入知识库" in cleared.json()["detail"]


def test_concurrent_save_attachment_to_library_is_atomic_and_idempotent(challenger_client):
    client, _ = challenger_client
    cid = client.post("/conversations", json={"title": "并发转存"}).json()["id"]
    att = client.post(
        "/attachments",
        data={"conversation_id": str(cid), "kind": "document"},
        files={"file": ("concurrent.txt", "并发附件内容验证唯一性。".encode("utf-8"), "text/plain")},
    ).json()
    client.post(f"/attachments/{att['id']}/parse").raise_for_status()

    def worker(idx: int):
        with use_workspace(1):
            return save_attachment_to_library(att["id"], enabled=True, title=f"并发标题{idx}")

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(worker, range(4)))

    assert len({item["source"]["id"] for item in results}) == 1
    assert sum(1 for item in results if item["reused"] is False) == 1
    assert sum(1 for item in results if item["reused"] is True) == 3
    with use_workspace(1):
        with connect() as conn:
            count = conn.execute(
                "SELECT COUNT(*) FROM library_sources WHERE json_extract(metadata_json, '$.attachment_transfer.attachment_id') = ?",
                (att["id"],),
            ).fetchone()[0]
            assert count == 1


def test_knowledge_search_handles_special_chars_and_trash_restore_cycle(challenger_client):
    client, _ = challenger_client
    doc = client.post(
        "/library/sources",
        json={"title": "边界检索", "content": "支持特殊字符 \" * AND () 检索验证。", "enabled": True},
    ).json()["source"]

    for query in ['"', "*", "AND", "()", "%", "_", "\\", "'; DROP TABLE library_sources; --"]:
        resp = client.get("/library/knowledge/search", params={"q": query})
        assert resp.status_code == 200

    client.patch(f"/library/sources/{doc['id']}/organization", json={"trashed": True}).raise_for_status()
    assert client.get("/library/knowledge/search", params={"q": "特殊字符"}).json()["chunks"] == []

    client.patch(f"/library/sources/{doc['id']}/organization", json={"trashed": False}).raise_for_status()
    restored_hits = client.get("/library/knowledge/search", params={"q": "特殊字符"}).json()["chunks"]
    assert len(restored_hits) == 1


def test_knowledge_facts_edge_cases_merge_and_retract_preservation(challenger_client):
    client, _ = challenger_client
    f1 = client.post("/library/facts", json={"category": "knowledge", "statement": "条目甲"}).json()
    assert client.post(f"/library/facts/{f1['id']}/merge", json={"target_fact_id": f1["id"]}).status_code == 422
    assert client.post(f"/library/facts/{f1['id']}/merge", json={"target_fact_id": 99999}).status_code == 404

    retracted = client.post(
        "/library/facts",
        json={"category": "knowledge", "statement": "已撤回条目", "canonical_key": "k_retract_probe", "status": "confirmed"},
    ).json()
    client.post(f"/library/facts/{retracted['id']}/retract").raise_for_status()
    reproposed = client.post(
        "/library/facts",
        json={"category": "knowledge", "statement": "已撤回条目", "canonical_key": "k_retract_probe", "status": "confirmed"},
    ).json()
    assert reproposed["status"] == "retracted"
    restored = client.post(
        "/library/facts",
        json={"category": "knowledge", "statement": "已撤回条目", "canonical_key": "k_retract_probe", "status": "confirmed", "restore_existing": True},
    ).json()
    assert restored["status"] == "confirmed"

    disputed = client.post(
        "/library/facts",
        json={"category": "knowledge", "statement": "已存疑条目", "canonical_key": "k_dispute_probe", "status": "confirmed"},
    ).json()
    client.post(f"/library/facts/{disputed['id']}/review", json={"action": "reject"}).raise_for_status()
    assert client.post(
        "/library/facts",
        json={"category": "knowledge", "statement": "已存疑条目", "canonical_key": "k_dispute_probe", "status": "confirmed"},
    ).json()["status"] == "disputed"
    restored_disputed = client.post(
        "/library/facts",
        json={"category": "knowledge", "statement": "已存疑条目", "canonical_key": "k_dispute_probe", "status": "confirmed", "restore_existing": True},
    ).json()
    assert restored_disputed["status"] == "confirmed"


def test_webp_image_mime_and_media_admission_and_search(challenger_client):
    """Regression: .webp images must resolve to image/webp across library & attachment admission/search."""
    client, _ = challenger_client
    webp = _image_bytes("WEBP")

    # 1. Direct KB import of blank .webp must fail with the image/media admission message
    rejected = client.post(
        "/library/sources/import",
        files=[("files", ("blank.webp", webp, "image/webp"))],
        data={"enabled": "true"},
    )
    assert rejected.status_code == 200
    assert rejected.json()["results"][0]["ok"] is False
    assert rejected.json()["results"][0]["error"] == "请先提取图片文字或补充文字说明后再加入知识库"

    # 2. File-library upload of .webp must classify mime_type as image/webp and emit is_media_caption=True when captioned
    uploaded = client.post(
        "/library/sources/import",
        files=[("files", ("diagram.webp", webp, "image/webp"))],
        data={"enabled": "false"},
    ).json()["results"][0]["source"]
    assert uploaded["mime_type"] == "image/webp"

    reject_enable = client.patch(f"/library/sources/{uploaded['id']}", json={"enabled": True})
    assert reject_enable.status_code == 422
    assert reject_enable.json()["detail"] == "请先提取图片文字或补充文字说明后再加入知识库"

    client.patch(
        f"/library/sources/{uploaded['id']}",
        json={"content": "WebP 架构示意图说明", "enabled": True},
    ).raise_for_status()
    hits = client.get("/library/knowledge/search", params={"q": "WebP"}).json()["chunks"]
    assert len(hits) == 1
    assert hits[0]["mime_type"] == "image/webp"
    assert hits[0]["is_media_caption"] is True

    # 3. Chat .webp attachment saved to library must also preserve image/webp mime_type
    cid = client.post("/conversations", json={"title": "WebP 附件"}).json()["id"]
    att = client.post(
        "/attachments",
        data={"conversation_id": str(cid), "kind": "image"},
        files={"file": ("shot.webp", webp, "image/webp")},
    ).json()
    assert att["content_type"] == "image/webp"
    saved = client.post(f"/attachments/{att['id']}/save-to-library", json={"enabled": False}).json()["source"]
    assert saved["mime_type"] == "image/webp"
