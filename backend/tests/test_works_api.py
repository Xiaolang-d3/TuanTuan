from __future__ import annotations

import base64
import hashlib
import io
import zipfile
from io import BytesIO
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from api_client import create_authenticated_client, register_authenticated_client
from app import db, works_service
from app.artifacts.service import ArtifactService
from app.chat.conversations import create_conversation
from app.chat.image_assets import begin_generation, persist_images
from app.domain import ModelResponse
from app.domain.agent import ModelImageOutput
from app.extensions.contracts import ExtensionContext
from app.jobs.repository import JobRepository
from app.jobs.worker import JobWorkerManager
from app.workspace import current_workspace_root, resolve_document_dir, use_workspace


def _seed_image(operation_id: str, cid: int, *, prompt: str, source_asset_id: str | None = None, created_at: str):
    buf = BytesIO()
    Image.new("RGB", (64, 48), "#223344").save(buf, "PNG")
    raw = buf.getvalue()
    with db.connect() as conn:
        conn.execute(
            "INSERT INTO image_studio_tasks "
            "(id, request_hash, conversation_id, prompt, size, model_name, status, source_asset_id, created_at) "
            "VALUES (?, 'hash', ?, ?, '4:3', 'test-img', 'done', ?, ?)",
            (operation_id, cid, prompt, source_asset_id, created_at),
        )
    begin_generation(operation_id, cid, {"model_name": "test-img"})
    response = ModelResponse(images=[ModelImageOutput(item_id="out", base64_data=base64.b64encode(raw).decode())])
    asset = persist_images(operation_id, response, "test-img")["assets"][0]
    return asset, raw


def _seed_ppt(topic: str, cid: int, *, ppt_bytes: bytes = b"pptx-payload", key: str):
    context = ExtensionContext.current()
    jobs = JobRepository(clock=lambda: 1000)
    job = jobs.enqueue("ppt.generate", {"topic": topic, "conversation_id": cid}, {}, context, key)
    claim = jobs.claim(context)
    root = current_workspace_root() / "jobs" / job["id"]
    root.mkdir(parents=True)
    service = ArtifactService(jobs)

    def publish(name: str, data: bytes):
        (root / name).write_bytes(data)
        row = service.publish(job["id"], claim["owner_token"], name, name, hashlib.sha256(data).hexdigest(), context)
        return {"id": row["id"], "version": row["version"], "filename": row["filename"]}

    p1 = publish("P01.png", b"png-1")
    p2 = publish("P02.png", b"png-2")
    deck = publish("汇报.pptx", ppt_bytes)
    jobs.finish(job["id"], claim["owner_token"], {"artifacts": [p2, deck, p1]}, context)
    return job["id"], deck, [p1, p2]


@pytest.fixture
def clients(tmp_path, monkeypatch):
    from app.main import app

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "works.db")
    monkeypatch.setattr(JobWorkerManager, "start", lambda self: None)
    owner = create_authenticated_client(app)
    other = register_authenticated_client(app, "other-works@example.test")
    try:
        yield owner, other, TestClient(app)
    finally:
        owner.close()
        other.close()


def test_v52_upgrade_adds_work_item_states(tmp_path):
    path = tmp_path / "upgrade.db"
    db.init_db(path)
    with db.connect(path) as conn:
        conn.execute("DROP TABLE work_item_states")
        conn.execute("DELETE FROM schema_migrations WHERE version > 52")
        conn.execute("INSERT OR IGNORE INTO schema_migrations(version, name) VALUES (52, 'model_profile_soft_delete')")
    db.init_db(path)
    with db.connect(path) as conn:
        assert conn.execute("SELECT MAX(version) FROM schema_migrations").fetchone()[0] == db.DB_SCHEMA_VERSION
        assert conn.execute("SELECT COUNT(*) FROM work_item_states").fetchone()[0] == 0

    # Defensive repair: early same-version DB missing cover_key self-heals on init_db.
    with db.connect(path) as conn:
        conn.execute("DROP TABLE work_item_states")
        conn.execute(
            "CREATE TABLE work_item_states ("
            "work_key TEXT PRIMARY KEY, custom_title TEXT, starred INTEGER NOT NULL DEFAULT 0, "
            "trashed_at TEXT, purged_at TEXT, updated_at TEXT NOT NULL DEFAULT '')"
        )
    db.init_db(path)
    with db.connect(path) as conn:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(work_item_states)")}
        assert "cover_key" in cols


def test_video_works_include_imports_and_keep_one_entry_after_archive(clients):
    owner, other, _ = clients
    with use_workspace(1), db.connect() as conn:
        root = resolve_document_dir()
        root.mkdir(parents=True, exist_ok=True)
        (root / "movie.mp4").write_bytes(b"movie")
        conn.executemany(
            "INSERT INTO video_studio_tasks(id,request_hash,mode,prompt,status,profile_id,video_path) "
            "VALUES (?, 'hash','text_to_video','日出',?,'test','movie.mp4')",
            [("sun", "done"), ("failed", "failed")],
        )
    upload = owner.post(
        "/library/sources/import", files={"files": ("clip.mp4", b"import", "video/mp4")}, data={"enabled": "false"},
    )
    source = upload.json()["results"][0]["source"]["id"]
    project = owner.post("/projects", json={"name": "短片"}).json()
    assert owner.post(f"/projects/{project['id']}/items", json={"kind": "video", "source_id": "sun"}).status_code == 201
    videos = owner.get("/works?kind=video").json()
    generated = next(item for item in videos["items"] if item["key"] == "video_task:sun")
    assert generated["projects"] == [{"id": project["id"], "name": "短片"}]
    assert {item["key"]: item["duration_sec"] for item in videos["items"]} == {
        "video_task:sun": 5, f"library_video:{source}": None,
    }
    assert videos["counts"]["video"] == videos["total"] == 2
    assert other.get("/works?kind=video").json()["total"] == 0
    assert {item["key"]: owner.get(item["download_path"]).content for item in videos["items"]} == {
        "video_task:sun": b"movie", f"library_video:{source}": b"import",
    }
    assert owner.patch("/works/item/video_task:sun", json={"title": "朝阳", "starred": True}).status_code == 200
    archived = owner.post("/video-studio/works/sun").json()["id"]
    assert owner.get("/works?kind=video").json()["total"] == 2
    assert owner.get("/works").json()["counts"]["video"] == 2
    with use_workspace(1), db.connect() as conn:
        conn.execute("DELETE FROM video_studio_tasks WHERE id = 'sun'")
    item, = owner.get("/works?kind=video&starred=true&q=朝阳").json()["items"]
    assert item["download_path"] == f"/video-studio/works/{archived}/file"
    assert owner.get(item["download_path"]).content == b"movie"
    result = owner.post("/works/batch/download", json={"keys": [item["key"], f"library_video:{source}"]})
    with zipfile.ZipFile(io.BytesIO(result.content)) as zipped:
        assert {zipped.read(name) for name in zipped.namelist()} == {b"movie", b"import"}
    assert owner.patch(f"/works/item/library_video:{source}", json={"trashed": True}).status_code == 200
    assert owner.get("/works?kind=video").json()["total"] == 1
    trashed, = owner.get("/works?kind=video&trashed=true").json()["items"]
    assert trashed["key"] == f"library_video:{source}"
    assert owner.patch(f"/works/item/library_video:{source}", json={"trashed": False}).status_code == 200
    assert owner.get("/works?kind=video").json()["total"] == 2


def test_all_works_filter_and_paginate_one_timeline(clients):
    owner, other, _ = clients
    with use_workspace(1):
        cid = create_conversation("全部作品")["id"]
        _seed_image("poster", cid, prompt="日出海报", created_at="2026-12-16 09:00:00")
        job_id, _, _ = _seed_ppt("季度汇报", cid, key="deck")
        with db.connect() as conn:
            conn.execute("UPDATE background_jobs SET updated_at='2026-12-16 08:00:00' WHERE id=?", (job_id,))
            conn.execute(
                "INSERT INTO video_studio_tasks(id,request_hash,mode,prompt,status,profile_id,video_path,created_at) "
                "VALUES ('sun','hash','text_to_video','日出短片','done','test','sun.mp4','2026-12-16 10:00:00')"
            )

    assert [item["kind"] for item in owner.get("/works").json()["items"]] == ["image"]
    response = owner.get("/works?kind=all&limit=2")
    assert response.status_code == 200
    first = response.json()
    assert [item["kind"] for item in first["items"]] == ["video", "image"]
    assert first["total"] == 3 and first["has_more"] is True
    assert first["counts"] == {"image": 1, "presentation": 1, "video": 1, "trash": 0}
    last = owner.get("/works?kind=all&limit=2&offset=2").json()
    assert [item["kind"] for item in last["items"]] == ["presentation"]
    assert last["has_more"] is False
    assert other.get("/works?kind=all").json()["total"] == 0

    found = owner.get("/works?kind=all&q=日出&sort=oldest").json()
    assert [item["kind"] for item in found["items"]] == ["image", "video"]
    assert owner.patch("/works/item/video_task:sun", json={"starred": True}).status_code == 200
    assert [item["key"] for item in owner.get("/works?kind=all&starred=true").json()["items"]] == ["video_task:sun"]
    for query, expected in [
        ("关于日出 图片", ["image"]),
        ("生成的视频", ["video"]),
        ("作品 PPT", ["presentation"]),
        ("演示文稿 季度", ["presentation"]),
        ("收藏", ["video"]),
        ("我收藏的日出", ["video"]),
        ("已收藏 图片", []),
        ("日出  TEST-IMG", ["image"]),
    ]:
        result = owner.get("/works", params={"kind": "all", "q": query}).json()
        assert [item["kind"] for item in result["items"]] == expected, query

    assert owner.patch("/works/item/video_task:sun", json={"trashed": True}).status_code == 200
    assert owner.get("/works?kind=all").json()["total"] == 2
    trash = owner.get("/works?kind=all&trashed=true").json()
    assert [item["key"] for item in trash["items"]] == ["video_task:sun"]
    assert trash["counts"]["trash"] == 1


def test_works_sort_by_name_or_size_and_filter_by_local_time(clients):
    owner, _, _ = clients
    with use_workspace(1), db.connect() as conn:
        conn.executemany(
            "INSERT INTO video_studio_tasks "
            "(id,request_hash,mode,prompt,status,profile_id,video_path,video_size_bytes,created_at) "
            "VALUES (?, 'hash','text_to_video',?,'done','test','clip.mp4',?,?)",
            [
                ("a", "Zebra", 20, "2026-12-15 15:59:59.999"),
                ("b", "apple", 10, "2026-12-15 16:00:00"),
                ("c", "日出", 30, "2026-12-16 16:00:00"),
            ],
        )

    by_name = owner.get("/works?kind=all&sort=name").json()
    assert [item["title"] for item in by_name["items"]] == ["apple", "Zebra", "日出"]
    by_size = owner.get("/works?kind=video&sort=size&limit=2").json()
    assert [item["size_bytes"] for item in by_size["items"]] == [30, 20]

    start = "2026-12-16T00:00:00+08:00"
    end = "2026-12-17T00:00:00+08:00"
    day = owner.get("/works", params={"kind": "all", "created_from": start, "created_to": end}).json()
    assert [item["title"] for item in day["items"]] == ["apple"]
    assert day["counts"]["video"] == day["total"] == 1
    assert owner.get("/works", params={"created_from": start, "created_to": end}).json()["counts"] == day["counts"]
    assert owner.get("/works", params={"kind": "all", "created_from": start}).json()["total"] == 2
    assert owner.get("/works", params={"kind": "all", "created_to": end}).json()["total"] == 2
    assert owner.get("/works?created_from=2026-12-16T00:00:00").status_code == 422
    assert owner.get("/works?created_to=invalid").status_code == 422


def test_works_expand_only_visible_slides_after_search_sort_and_pagination(clients, monkeypatch):
    owner, _, _ = clients
    with use_workspace(1):
        cid = create_conversation("作品分页")["id"]
        image, _ = _seed_image("op-page", cid, prompt="海报", created_at="2026-12-16 09:00:00.000")
        for idx, name in enumerate(["C", "A", "B"], 1):
            _seed_ppt(name, cid, key=f"ppt-page-{name}", ppt_bytes=b"x" * idx)

    # 只有实际展示的幻灯片需要对文件名做自然排序。
    sorted_names = []
    natural_key = works_service._natural_key

    def track_sort(name):
        sorted_names.append(name)
        return natural_key(name)

    monkeypatch.setattr(works_service, "_natural_key", track_sort)
    assert owner.get(f"/works/item/image_asset:{image['id']}").status_code == 200
    assert owner.get("/works").json()["counts"]["presentation"] == 3
    assert owner.get("/works", params={"q": "PPT 汇报.pptx"}).json()["counts"]["presentation"] == 3
    assert sorted_names == []
    page = owner.get("/works?kind=presentation&sort=name&limit=1&offset=1").json()
    assert page["total"] == 3 and page["has_more"]
    item, = page["items"]
    assert item["title"] == "B" and item["size_bytes"] == 3
    assert len(sorted_names) == len(item["slides"]) == 2
    assert owner.get("/works?kind=all&sort=size&limit=1&offset=1").json()["items"] == [item]
    assert len(sorted_names) == 4
    assert owner.get(f"/works/item/{item['key']}").json() == item
    assert len(sorted_names) == 6
    archive = owner.post("/works/batch/download", json={"keys": [item["key"]]})
    with zipfile.ZipFile(io.BytesIO(archive.content)) as zipped:
        assert zipped.read(zipped.namelist()[0]) == b"xxx"
    assert len(sorted_names) == 6


def test_works_lineage_slides_mutations_zip_and_isolation(clients):
    owner, other, anon = clients
    assert anon.get("/works").status_code == 401

    with use_workspace(1):
        cid = create_conversation("作品空间测试")["id"]
        a1, _ = _seed_image("op-v1", cid, prompt="初始极简海报", created_at="2026-12-16 10:00:00.000")
        a2, raw2 = _seed_image("op-v2", cid, prompt="改为暖色光影", source_asset_id=a1["id"], created_at="2026-12-16 10:05:00.000")
        a3, _ = _seed_image("op-solo", cid, prompt="独立建筑概念图", created_at="2026-12-15 09:00:00.000")
        job_id, deck, _ = _seed_ppt("季度总结汇报", cid, ppt_bytes=b"fake-pptx-content", key="ppt-summary")

    # Archive a2 via existing studio works endpoint & archive PPT via final works endpoint.
    archived_img = owner.post(f"/image-studio/works/{a2['id']}").json()
    archived_ppt = owner.post(f"/works/final/artifacts/{deck['id']}/versions/{deck['version']}").json()

    # Create a project and link the archived image.
    proj = owner.post("/projects", json={"name": "品牌升级"}).json()
    assert owner.post(f"/projects/{proj['id']}/items", json={"kind": "image_work", "source_id": archived_img["id"]}).status_code == 201

    # Image listing folds v1 + v2 into one item without duplicating archived a2.
    img_res = owner.get("/works", params={"kind": "image"}).json()
    assert img_res["counts"] == {"image": 2, "presentation": 1, "video": 0, "trash": 0}
    assert [item["key"] for item in img_res["items"]] == [f"image_work:{archived_img['id']}", f"image_asset:{a3['id']}"]
    stacked = img_res["items"][0]
    assert [v["label"] for v in stacked["versions"]] == ["v1 原图", "v2 编辑"]
    thumbnails = [f"/chat-assets/{a1['id']}/thumbnail", f"/image-studio/works/{archived_img['id']}/thumbnail"]
    assert stacked["thumbnail_path"] == thumbnails[1] + "?size=480"
    for version, path in zip(stacked["versions"], thumbnails, strict=True):
        assert version["thumbnail_path"] == path + "?size=480"
        assert version["preview_path"] == path + "?size=1600"
        assert version["file_path"].endswith("/file")
    assert stacked["projects"] == [{"id": proj["id"], "name": "品牌升级"}]

    # Presentation listing merges final_work with job slides & conversation_id without duplicate cards.
    ppt_res = owner.get("/works", params={"kind": "presentation"}).json()
    assert len(ppt_res["items"]) == 1
    ppt = ppt_res["items"][0]
    assert ppt["key"] == f"final_work:{archived_ppt['id']}"
    assert ppt["conversation_id"] == cid
    assert [s["label"] for s in ppt["slides"]] == ["第 1 页", "第 2 页"]
    assert ppt["thumbnail_path"] == ppt["slides"][0]["preview_path"].removesuffix("file") + "thumbnail?size=480"
    for slide in ppt["slides"]:
        assert slide["preview_path"].endswith("/file")
        assert slide["display_path"] == slide["preview_path"].removesuffix("file") + "thumbnail?size=1600"
        assert slide["thumbnail_path"] == slide["preview_path"].removesuffix("file") + "thumbnail?size=240"
    assert owner.get(f"/works/item/presentation:{job_id}").json() == ppt
    assert ppt_res["counts"] == img_res["counts"]
    assert owner.get("/works", params={"kind": "video", "q": "图片 初始"}).json()["counts"]["image"] == 1

    # Search, sort, and pagination.
    assert len(owner.get("/works", params={"kind": "image", "q": "暖色"}).json()["items"]) == 1
    assert len(owner.get("/works", params={"kind": "image", "q": "品牌升级"}).json()["items"]) == 1
    page1 = owner.get("/works", params={"kind": "image", "limit": 1, "offset": 0, "sort": "oldest"}).json()
    assert page1["has_more"] is True and page1["total"] == 2
    assert page1["items"][0]["key"] == f"image_asset:{a3['id']}"

    # Deep link resolves even when querying an older version key in the lineage.
    assert owner.get(f"/works/item/image_asset:{a1['id']}").json()["key"] == stacked["key"]

    # Isolation check.
    assert other.get("/works").json()["items"] == []
    assert other.patch(f"/works/item/{stacked['key']}", json={"starred": True}).status_code == 404

    # Rename & star.
    renamed = owner.patch(f"/works/item/{stacked['key']}", json={"title": "主视觉定稿图", "starred": True})
    assert renamed.status_code == 200
    assert renamed.json()["title"] == "主视觉定稿图"
    assert renamed.json()["starred"] is True
    assert len(owner.get("/works", params={"kind": "image", "starred": True}).json()["items"]) == 1

    # Validation errors.
    assert owner.patch(f"/works/item/{stacked['key']}", json={"title": "   "}).status_code == 422
    assert owner.patch("/works/item/bad-key", json={"starred": True}).status_code == 422

    # Batch ZIP download.
    zip_resp = owner.post("/works/batch/download", json={"keys": [stacked["key"], ppt["key"]]})
    assert zip_resp.status_code == 200
    assert zip_resp.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(io.BytesIO(zip_resp.content)) as zf:
        names = zf.namelist()
        assert len(names) == 2
        assert zf.read(names[1]) == b"fake-pptx-content"

    # Trashing stacked item hides ALL versions (no v1 leak!) and supports restore.
    assert owner.post("/works/batch/trash", json={"keys": [stacked["key"]], "trashed": True}).status_code == 200
    live_after_trash = owner.get("/works", params={"kind": "image"}).json()
    assert [i["key"] for i in live_after_trash["items"]] == [f"image_asset:{a3['id']}"]
    assert live_after_trash["counts"]["trash"] == 1
    assert owner.get("/works?kind=video&q=收藏&trashed=true").json()["counts"] == {
        "image": 1, "presentation": 0, "video": 0, "trash": 1,
    }
    assert len(owner.get("/works", params={"kind": "image", "trashed": True}).json()["items"]) == 1

    # Undo restore.
    assert owner.post("/works/batch/trash", json={"keys": [stacked["key"]], "trashed": False}).status_code == 200
    assert owner.get("/works", params={"kind": "image"}).json()["counts"]["image"] == 2

    # Permanent delete & empty trash.
    assert owner.delete(f"/works/item/{stacked['key']}").status_code == 204
    assert owner.get(f"/works/item/{stacked['key']}").status_code == 404
    assert owner.patch(f"/works/item/image_asset:{a3['id']}", json={"trashed": True}).status_code == 200
    assert owner.post("/works/trash/empty").json() == {"purged": 1}
    assert owner.get("/works", params={"kind": "image", "trashed": True}).json()["items"] == []


def _png_bytes(color: str) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (64, 48), color).save(buf, "PNG")
    return buf.getvalue()


def test_cover_version_delete_pdf_and_search_project_sync(clients):
    owner, _, _ = clients
    with use_workspace(1):
        cid = create_conversation("封面与PDF同步")["id"]
        v1, _ = _seed_image("op-c1", cid, prompt="原图场景", created_at="2026-12-16 09:00:00.000")
        v2, _ = _seed_image("op-c2", cid, prompt="精修版本", source_asset_id=v1["id"], created_at="2026-12-16 09:05:00.000")

        context = ExtensionContext.current()
        jobs = JobRepository(clock=lambda: 1000)
        job = jobs.enqueue("ppt.generate", {"topic": "年终总结", "conversation_id": cid}, {}, context, "ppt-pdf")
        claim = jobs.claim(context)
        root = current_workspace_root() / "jobs" / job["id"]
        root.mkdir(parents=True)
        service = ArtifactService(jobs)
        artifacts = []
        for name, data in [("P01.png", _png_bytes("#112233")), ("P02.png", _png_bytes("#445566")), ("总结.pptx", b"pptx")]:
            (root / name).write_bytes(data)
            row = service.publish(job["id"], claim["owner_token"], name, name, hashlib.sha256(data).hexdigest(), context)
            artifacts.append({"id": row["id"], "version": row["version"], "filename": row["filename"]})
        jobs.finish(job["id"], claim["owner_token"], {"artifacts": artifacts}, context)

    archived = owner.post(f"/image-studio/works/{v2['id']}").json()
    stacked_key = f"image_work:{archived['id']}"
    ppt_key = f"presentation:{job['id']}"

    proj = owner.post("/projects", json={"name": "同步项目"}).json()
    assert owner.post(f"/projects/{proj['id']}/items", json={"kind": "image_work", "source_id": archived["id"]}).status_code == 201

    # Rename & star, then verify global search + project reflect custom title and trash filtering.
    assert owner.patch(f"/works/item/{stacked_key}", json={"title": "全局同步主图", "starred": True}).status_code == 200
    search_hits = owner.get("/search", params={"q": "全局同步"}).json()["items"]
    assert any(hit["title"] == "全局同步主图" for hit in search_hits)
    proj_detail = owner.get(f"/projects/{proj['id']}").json()
    assert any(item["title"] == "全局同步主图" for item in proj_detail["items"])

    assert owner.patch(f"/works/item/{stacked_key}", json={"trashed": True}).status_code == 200
    assert owner.get("/search", params={"q": "全局同步"}).json()["items"] == []
    assert owner.get(f"/projects/{proj['id']}").json()["items"] == []
    assert owner.patch(f"/works/item/{stacked_key}", json={"trashed": False}).status_code == 200

    # Pin v1 as cover & reject unrelated version_key.
    v1_key = f"image_asset:{v1['id']}"
    cover_resp = owner.post(f"/works/item/{stacked_key}/cover", json={"version_key": v1_key})
    assert cover_resp.status_code == 200
    assert cover_resp.json()["cover_key"] == v1_key
    assert f"/chat-assets/{v1['id']}/thumbnail" in cover_resp.json()["thumbnail_path"]
    assert owner.post(f"/works/item/{stacked_key}/cover", json={"version_key": ppt_key}).status_code == 422

    # Delete head version v2; v1 inherits title/star/project link and cannot be deleted as last version.
    del_resp = owner.delete(f"/works/version/{stacked_key}")
    assert del_resp.status_code == 200
    remaining = del_resp.json()
    assert remaining["key"] == v1_key
    assert remaining["title"] == "全局同步主图"
    assert remaining["starred"] is True
    assert len(remaining["versions"]) == 1
    assert any(item["title"] == "全局同步主图" for item in owner.get(f"/projects/{proj['id']}").json()["items"])
    assert owner.delete(f"/works/version/{v1_key}").status_code == 422

    # Presentation PDF export compiles slide PNGs cleanly.
    pdf_resp = owner.get(f"/works/item/{ppt_key}/pdf")
    assert pdf_resp.status_code == 200
    assert pdf_resp.headers["content-type"] == "application/pdf"
    assert pdf_resp.content.startswith(b"%PDF-")
    assert owner.get(f"/works/item/{v1_key}/pdf").status_code == 422
