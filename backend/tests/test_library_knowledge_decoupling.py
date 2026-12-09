from __future__ import annotations

from io import BytesIO

import pytest
from PIL import Image

from app import db
from app.attachments.service import AttachmentStore
from app.db import connect, init_db
from app.documents.blocks import DocumentTarget
from app.library.evidence import evidence_for_target
from app.library.knowledge import get_knowledge, merge_knowledge, propose_knowledge
from app.library.source_versions import get_source_version
from app.library.sources import create_text_source, get_source_file, update_source
from app.main import app
from app.workspace import resolve_document_dir, use_workspace
from api_client import create_authenticated_client


def _png_bytes() -> bytes:
    buffer = BytesIO()
    Image.new("RGB", (16, 16), "white").save(buffer, format="PNG")
    return buffer.getvalue()


@pytest.fixture
def workspace_client(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "accounts.db")
    init_db()
    store = AttachmentStore(local_root=tmp_path / "attachments")
    monkeypatch.setattr("app.attachments.service.get_attachment_store", lambda: store)
    with create_authenticated_client(app) as client:
        yield client, store


def _vec_count(conn, chunk_ids: list[int]) -> int:
    has_vec = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE name = 'vec_knowledge'"
    ).fetchone()
    if not has_vec or not chunk_ids:
        return 0
    try:
        from app.knowledge.service import _load_sqlite_vec

        _load_sqlite_vec(conn)
    except Exception:
        return 0
    placeholders = ",".join("?" for _ in chunk_ids)
    return conn.execute(
        f"SELECT COUNT(*) FROM vec_knowledge WHERE rowid IN ({placeholders})",
        tuple(chunk_ids),
    ).fetchone()[0]


def test_source_import_and_create_default_disabled_and_reject_empty_media_on_enable(workspace_client):
    client, _ = workspace_client
    text_resp = client.post("/library/sources", json={"title": "文件笔记", "content": "默认保存不入库的正文"})
    assert text_resp.status_code == 200
    assert text_resp.json()["source"]["enabled"] is False

    enabled_text = client.post(
        "/library/sources",
        json={"title": "知识文档", "content": "显式加入知识库的量子计算笔记", "enabled": True},
    )
    assert enabled_text.status_code == 200
    assert enabled_text.json()["source"]["enabled"] is True

    # 我的文件默认上传（enabled=false）允许无字图片和空解析文件保留原文件
    file_upload = client.post(
        "/library/sources/import",
        files=[
            ("files", ("photo.png", _png_bytes(), "image/png")),
            ("files", ("clip.mp4", b"fake-mp4-bytes", "video/mp4")),
        ],
        data={"enabled": "false"},
    )
    assert file_upload.status_code == 200
    file_results = file_upload.json()["results"]
    assert all(item["ok"] and item["source"]["enabled"] is False for item in file_results)
    existing_count = len(client.get("/library/sources").json())

    # 知识库显式入库（enabled=true）拒绝无文字图片、视频及无可读正文文件，且不泄漏数据库行或磁盘文件
    rejected = client.post(
        "/library/sources/import",
        files=[
            ("files", ("blank.png", _png_bytes(), "image/png")),
            ("files", ("blank.mp4", b"fake-mp4-bytes", "video/mp4")),
            ("files", ("empty.pdf", b"%PDF-not-readable", "application/pdf")),
        ],
        data={"enabled": "true"},
    )
    assert rejected.status_code == 200
    results = rejected.json()["results"]
    assert results[0]["ok"] is False
    assert results[0]["error"] == "请先提取图片文字或补充文字说明后再加入知识库"
    assert results[1]["ok"] is False
    assert results[1]["error"] == "请先提取图片文字或补充文字说明后再加入知识库"
    assert results[2]["ok"] is False
    assert results[2]["error"] == "该文件没有可检索文字，请先补充正文"

    assert len(client.get("/library/sources").json()) == existing_count
    with use_workspace(1):
        library_dir = resolve_document_dir() / "library"
        assert not (library_dir / str(existing_count + 1)).exists()
        assert not (library_dir / str(existing_count + 2)).exists()


def test_disable_source_clears_chunks_and_vectors_while_preserving_file_and_evidence_error(workspace_client):
    client, _ = workspace_client
    imported = client.post(
        "/library/sources/import",
        files={"files": ("guide.md", "知识库专有关键词：微内核架构设计。".encode("utf-8"), "text/markdown")},
        data={"enabled": "true"},
    )
    assert imported.status_code == 200
    source = imported.json()["results"][0]["source"]
    source_id = source["id"]
    assert source["enabled"] is True

    with use_workspace(1):
        stored_path, _, _ = get_source_file(source_id)
        assert stored_path.is_file()
        version = get_source_version(source_id, source["source_revision"])
        block_id = version["blocks"][0]["block_id"]
        with connect() as conn:
            chunk_rows = conn.execute(
                "SELECT id FROM knowledge_chunks WHERE source_type = 'library_source' AND source_id = ?",
                (str(source_id),),
            ).fetchall()
            chunk_ids = [row["id"] for row in chunk_rows]
            assert chunk_ids
            assert _vec_count(conn, chunk_ids) == len(chunk_ids)

    # 移出知识库：清理 knowledge_chunks 与 vec_knowledge，但保留原文件和 library_sources 行
    disabled = client.patch(f"/library/sources/{source_id}", json={"enabled": False})
    assert disabled.status_code == 200
    assert disabled.json()["enabled"] is False

    with use_workspace(1):
        assert get_source_file(source_id)[0].is_file()
        with connect() as conn:
            remaining_chunks = conn.execute(
                "SELECT COUNT(*) FROM knowledge_chunks WHERE source_type = 'library_source' AND source_id = ?",
                (str(source_id),),
            ).fetchone()[0]
            assert remaining_chunks == 0
            assert _vec_count(conn, chunk_ids) == 0
        with pytest.raises(ValueError, match="来源未加入知识库"):
            evidence_for_target(
                DocumentTarget(source_kind="library", source_id=source_id, source_revision=source["source_revision"]),
                block_id,
                automatic=True,
            )

    # 无文本图片直接启用被拒，补充文字说明后再启用可索引
    img = client.post(
        "/library/sources/import",
        files={"files": ("diagram.png", _png_bytes(), "image/png")},
        data={"enabled": "false"},
    ).json()["results"][0]["source"]
    reject_enable = client.patch(f"/library/sources/{img['id']}", json={"enabled": True})
    assert reject_enable.status_code == 422
    assert "请先提取图片文字或补充文字说明后再加入知识库" in reject_enable.json()["detail"]

    re_enabled = client.patch(
        f"/library/sources/{img['id']}",
        json={"content": "示意图文字说明：星云拓扑结构", "enabled": True},
    )
    assert re_enabled.status_code == 200
    assert re_enabled.json()["enabled"] is True
    with use_workspace(1):
        with connect() as conn:
            assert conn.execute(
                "SELECT COUNT(*) FROM knowledge_chunks WHERE source_type = 'library_source' AND source_id = ?",
                (str(img["id"]),),
            ).fetchone()[0] >= 1


def test_knowledge_facts_crud_status_preservation_retract_and_merge(workspace_client):
    client, _ = workspace_client
    assert client.post("/library/facts", json={"category": "   ", "statement": "有效内容"}).status_code == 422
    assert client.post("/library/facts", json={"category": "knowledge", "statement": "   "}).status_code == 422

    pending_resp = client.post(
        "/library/facts",
        json={"category": "knowledge", "statement": "默认待确认条目", "locator": "对话附件：plan.md"},
    )
    assert pending_resp.status_code == 200
    pending = pending_resp.json()
    assert pending["status"] == "pending"
    assert pending["evidence"][0]["locator"] == "对话附件：plan.md"

    confirmed_resp = client.post(
        "/library/facts",
        json={
            "category": "project",
            "statement": "直接确认条目",
            "status": "confirmed",
            "sensitivity": "public",
            "locator": "第 2 章",
        },
    )
    assert confirmed_resp.status_code == 200
    confirmed = confirmed_resp.json()
    assert confirmed["status"] == "confirmed"

    # PATCH 保留原有审核状态
    edited_pending = client.patch(f"/library/facts/{pending['id']}", json={"statement": "编辑后的待确认条目"})
    assert edited_pending.status_code == 200
    assert edited_pending.json()["status"] == "pending"
    assert edited_pending.json()["statement"] == "编辑后的待确认条目"

    edited_confirmed = client.patch(
        f"/library/facts/{confirmed['id']}",
        json={"statement": "编辑后的已确认条目", "sensitivity": "sensitive"},
    )
    assert edited_confirmed.status_code == 200
    assert edited_confirmed.json()["status"] == "confirmed"
    assert edited_confirmed.json()["sensitivity"] == "sensitive"

    # 合并：source 变为 superseded，PATCH 和 retract 均拒绝 superseded
    merged = client.post(
        f"/library/facts/{pending['id']}/merge",
        json={"target_fact_id": confirmed["id"]},
    )
    assert merged.status_code == 200
    assert len(merged.json()["evidence"]) == 2
    assert client.patch(f"/library/facts/{pending['id']}", json={"statement": "不可编辑"}).status_code == 422
    assert client.post(f"/library/facts/{pending['id']}/retract").status_code == 422

    # 撤回独立条目
    extra = client.post(
        "/library/facts",
        json={"category": "knowledge", "statement": "待撤回条目", "status": "confirmed"},
    ).json()
    retracted = client.post(f"/library/facts/{extra['id']}/retract")
    assert retracted.status_code == 200
    assert retracted.json()["status"] == "retracted"
    assert client.post("/library/facts/99999/retract").status_code == 404


def test_knowledge_search_isolates_conversation_attachments_disabled_and_trashed_sources(workspace_client):
    client, _ = workspace_client
    doc_a = client.post(
        "/library/sources",
        json={"title": "量子检索文档", "content": "量子纠错编码是核心方案。", "enabled": True},
    ).json()["source"]
    doc_b = client.post(
        "/library/sources",
        json={"title": "未入库草稿", "content": "量子纠错编码未入库草稿。", "enabled": False},
    ).json()["source"]
    img = client.post(
        "/library/sources/import",
        files={"files": ("chart.png", _png_bytes(), "image/png")},
        data={"enabled": "false"},
    ).json()["results"][0]["source"]
    client.patch(
        f"/library/sources/{img['id']}",
        json={"content": "图表说明：量子纠错实验曲线。", "enabled": True},
    ).raise_for_status()

    col = client.post("/library/collections", json={"name": "量子专题", "source_ids": [doc_a["id"]]}).json()
    client.post(
        "/library/facts",
        json={
            "category": "knowledge",
            "statement": "优先采用量子纠错编码方案",
            "status": "confirmed",
            "source_id": doc_a["id"],
            "excerpt": "量子纠错编码",
        },
    ).raise_for_status()

    # 对话附件即使已索引到 knowledge_chunks(source_type='conversation_attachment') 也绝不能出现在知识库检索中
    cid = client.post("/conversations", json={"title": "临时会话"}).json()["id"]
    att = client.post(
        "/attachments",
        data={"conversation_id": str(cid), "kind": "document"},
        files={"file": ("chat-secret.txt", "对话私有关键词：量子纠错私密附件内容".encode("utf-8"), "text/plain")},
    ).json()
    client.post(f"/attachments/{att['id']}/parse").raise_for_status()
    with use_workspace(1):
        with connect() as conn:
            assert conn.execute(
                "SELECT COUNT(*) FROM knowledge_chunks WHERE source_type = 'conversation_attachment' AND source_id = ?",
                (att["id"],),
            ).fetchone()[0] >= 1

    blank = client.get("/library/knowledge/search?q=   ")
    assert blank.status_code == 200 and blank.json() == {"query": "", "chunks": [], "facts": []}

    search_all = client.get("/library/knowledge/search?q=量子纠错")
    assert search_all.status_code == 200
    payload = search_all.json()
    returned_source_ids = {chunk["source_id"] for chunk in payload["chunks"]}
    assert doc_a["id"] in returned_source_ids
    assert img["id"] in returned_source_ids
    assert doc_b["id"] not in returned_source_ids
    assert all("私密附件内容" not in chunk["content"] for chunk in payload["chunks"])
    img_chunk = next(chunk for chunk in payload["chunks"] if chunk["source_id"] == img["id"])
    assert img_chunk["is_media_caption"] is True
    assert len(payload["facts"]) == 1

    # 对话附件专属关键词检索应为空
    isolated = client.get("/library/knowledge/search?q=私密附件内容")
    assert isolated.status_code == 200
    assert isolated.json()["chunks"] == []

    # 主题集合过滤与 404 校验
    filtered = client.get(f"/library/knowledge/search?q=量子纠错&collection_id={col['id']}")
    assert filtered.status_code == 200
    assert {chunk["source_id"] for chunk in filtered.json()["chunks"]} == {doc_a["id"]}
    assert client.get("/library/knowledge/search?q=量子纠错&collection_id=99999").status_code == 404

    # 移入回收站后不再出现在知识检索中
    client.patch(f"/library/sources/{doc_a['id']}/organization", json={"trashed": True}).raise_for_status()
    after_trash = client.get("/library/knowledge/search?q=量子纠错").json()
    assert doc_a["id"] not in {chunk["source_id"] for chunk in after_trash["chunks"]}


def test_attachment_save_to_library_transfers_upgrades_and_validates(workspace_client):
    client, _ = workspace_client
    cid = client.post("/conversations", json={"title": "附件流转"}).json()["id"]
    folder = client.post("/library/folders", json={"name": "对话保存"}).json()

    # 1. 文档附件：先解析，再保存到我的文件（enabled=False），然后升级加入知识库（enabled=True）
    doc_att = client.post(
        "/attachments",
        data={"conversation_id": str(cid), "kind": "document"},
        files={"file": ("arch.txt", "星云微内核设计规范。".encode("utf-8"), "text/plain")},
    ).json()
    client.post(f"/attachments/{doc_att['id']}/parse").raise_for_status()

    saved_files = client.post(
        f"/attachments/{doc_att['id']}/save-to-library",
        json={"enabled": False, "folder_id": folder["id"], "title": "自定义架构标题"},
    )
    assert saved_files.status_code == 200
    body = saved_files.json()
    assert body["reused"] is False
    assert body["source"]["enabled"] is False
    assert body["source"]["folder_id"] == folder["id"]
    assert body["source"]["title"] == "自定义架构标题"

    with use_workspace(1):
        with connect() as conn:
            assert conn.execute(
                "SELECT COUNT(*) FROM knowledge_chunks WHERE source_type = 'library_source' AND source_id = ?",
                (str(body["source"]["id"]),),
            ).fetchone()[0] == 0

    # 再次仅保存应幂等复用
    reused = client.post(f"/attachments/{doc_att['id']}/save-to-library", json={"enabled": False}).json()
    assert reused["reused"] is True and reused["source"]["id"] == body["source"]["id"]

    # 显式加入知识库应升级 enabled=True 并以自定义标题建立索引
    upgraded = client.post(f"/attachments/{doc_att['id']}/save-to-library", json={"enabled": True}).json()
    assert upgraded["reused"] is True
    assert upgraded["source"]["enabled"] is True
    with use_workspace(1):
        with connect() as conn:
            row = conn.execute(
                "SELECT title, content FROM knowledge_chunks WHERE source_type = 'library_source' AND source_id = ?",
                (str(body["source"]["id"]),),
            ).fetchone()
            assert row is not None
            assert row["title"] == "自定义架构标题"
            assert "星云微内核" in row["content"]

    # 2. 无文字图片附件：允许保存到我的文件，但直接加入知识库返回 422
    img_att = client.post(
        "/attachments",
        data={"conversation_id": str(cid), "kind": "image"},
        files={"file": ("snap.png", _png_bytes(), "image/png")},
    ).json()
    reject_img = client.post(f"/attachments/{img_att['id']}/save-to-library", json={"enabled": True})
    assert reject_img.status_code == 422
    assert reject_img.json()["detail"] == "请先提取图片文字或补充文字说明后再加入知识库"
    img_saved = client.post(f"/attachments/{img_att['id']}/save-to-library", json={"enabled": False})
    assert img_saved.status_code == 200 and img_saved.json()["source"]["enabled"] is False

    # 3. 无可读正文文档附件：直接加入知识库返回 422
    empty_doc = client.post(
        "/attachments",
        data={"conversation_id": str(cid), "kind": "document"},
        files={"file": ("empty.txt", b"raw-bytes", "text/plain")},
    ).json()
    reject_doc = client.post(f"/attachments/{empty_doc['id']}/save-to-library", json={"enabled": True})
    assert reject_doc.status_code == 422
    assert reject_doc.json()["detail"] == "该附件没有可检索文字，不能直接加入知识库"

    # 4. 含已提取文字的图片附件可以直接加入知识库（自定义 title）
    captioned_img = client.post(
        "/attachments",
        data={"conversation_id": str(cid), "kind": "image"},
        files={"file": ("ocr.png", _png_bytes(), "image/png")},
    ).json()
    with use_workspace(1):
        with connect() as conn:
            conn.execute(
                "UPDATE attachments SET parsed_text = ?, redacted_text = ?, parse_status = 'parsed' WHERE id = ?",
                ("提取的图片文字：架构图说明", "提取的图片文字：架构图说明", captioned_img["id"]),
            )
    direct_img = client.post(
        f"/attachments/{captioned_img['id']}/save-to-library",
        json={"enabled": True, "title": "带文字的架构截图"},
    )
    assert direct_img.status_code == 200
    assert direct_img.json()["source"]["enabled"] is True
    assert direct_img.json()["source"]["title"] == "带文字的架构截图"
    with use_workspace(1):
        with connect() as conn:
            chunk = conn.execute(
                "SELECT title FROM knowledge_chunks WHERE source_type = 'library_source' AND source_id = ?",
                (str(direct_img.json()["source"]["id"]),),
            ).fetchone()
            assert chunk is not None and chunk["title"] == "带文字的架构截图"

    # 5. 异常路径
    assert client.post("/attachments/missing-id/save-to-library", json={"enabled": False}).status_code == 404
    assert client.post(
        f"/attachments/{doc_att['id']}/save-to-library",
        json={"enabled": False, "folder_id": 99999},
    ).status_code == 422
