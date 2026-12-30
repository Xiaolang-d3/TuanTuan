"""End-to-end API tests for /video-studio/* endpoints, persistence, boundary and DB v54."""
from __future__ import annotations

import asyncio
import base64
import time
from io import BytesIO
from pathlib import Path
from unittest.mock import AsyncMock
from uuid import uuid4

import av
import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from api_client import create_authenticated_client
from app import db
from app.agent.model_catalog import create_model_connection, get_model_catalog
from app.agent.model_purposes import save_purpose_default
from app.db import DB_SCHEMA_VERSION, connect, init_db
from app.persistence.upgrades import initialize_workspace
from app.video_studio import service as video_service

_FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"


def _png_data_url(color: str = "royalblue") -> str:
    buf = BytesIO()
    Image.new("RGB", (64, 36), color).save(buf, "PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _wait_until_settled(client: TestClient, task_id: str, timeout_sec: float = 3.0) -> dict:
    deadline = time.monotonic() + timeout_sec
    last: dict = {}
    while time.monotonic() < deadline:
        res = client.get(f"/video-studio/tasks/{task_id}")
        assert res.status_code == 200
        last = res.json()
        if last["status"] in {"done", "failed", "uncertain", "cancelled"}:
            return last
        time.sleep(0.03)
    raise AssertionError(f"Task {task_id} did not settle in time; last={last}")


@pytest.fixture
def video_client(tmp_path, monkeypatch):
    from app.main import app

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "video-api.db")
    monkeypatch.setattr(video_service, "POLL_INTERVAL_SECONDS", 0.02)
    init_db()
    with create_authenticated_client(app) as client:
        conn = create_model_connection({
            "name": "外部视频服务",
            "api_key": "sk-video-test",
            "model_base_url": "https://video.example.test/v1",
            "model_protocol": "auto",
            "model_name": "sora-2",
        })
        profiles = get_model_catalog()["profiles"]
        video_profile_id = next(p["id"] for p in profiles if p["connection_id"] == conn["id"])

        local_conn = create_model_connection({
            "name": "本地视频网关",
            "api_key": "local-key",
            "model_base_url": "http://127.0.0.1:8188/v1",
            "model_protocol": "auto",
            "model_name": "wan2.1",
        })
        profiles = get_model_catalog()["profiles"]
        local_profile_id = next(p["id"] for p in profiles if p["connection_id"] == local_conn["id"])

        save_purpose_default("video", {"profile_id": video_profile_id, "expected_version": get_model_catalog()["purpose_version"]})
        yield client, {"external": video_profile_id, "local": local_profile_id}


@pytest.mark.parametrize('model, url, resolution, path', [
    ('MiniMax-H3', 'https://api.minimax.io/v2', '2k', '/v2/video_generation'),
    ('wan2.7-t2v', 'https://demo.ap-southeast-1.maas.aliyuncs.com/api/v1', '1080p',
     '/api/v1/services/aigc/video-generation/video-synthesis'),
])
def test_native_video_catalog_matches_actual_submission(video_client, monkeypatch, model, url, resolution, path):
    client, _ = video_client
    service = create_model_connection({'name': model, 'api_key': 'test', 'model_base_url': url,
                                       'model_protocol': 'auto', 'model_name': model})
    profile = next(p for p in get_model_catalog()['profiles'] if p['connection_id'] == service['id'])
    assert 15 in profile['video_options']['durations']
    sent = []

    def reject(request):
        sent.append(request.url.path)
        return httpx.Response(400, json={'error': {'message': 'test'}})

    build = video_service.build_video_provider
    monkeypatch.setattr(video_service, 'build_video_provider', lambda connection: build(connection, transport=httpx.MockTransport(reject)))
    task = str(uuid4())
    response = client.post('/video-studio/generate', json={
        'request_id': task, 'mode': 'text_to_video', 'profile_id': profile['id'],
        'prompt': '云', 'resolution': resolution, 'duration_sec': 15,
    })
    assert response.status_code == 202, response.text
    assert _wait_until_settled(client, task)['status'] == 'failed'
    assert sent == [path]


def test_h3_rejects_stale_parameters_before_creating_tasks(video_client, monkeypatch):
    client, _ = video_client
    service = create_model_connection({
        'name': 'H3', 'api_key': 'test', 'model_base_url': 'https://cf.api.fan/v1',
        'model_protocol': 'auto', 'model_name': 'MiniMax-H3',
    })
    profile = next(p for p in get_model_catalog()['profiles'] if p['connection_id'] == service['id'])
    assert profile['video_options']['resolutions'] == ['768p']
    assert profile['video_options']['sizeFormat'] == 'auto'
    sent = []

    def reject(request):
        sent.append(request.read())
        return httpx.Response(400, json={'error': {'message': '仅支持分辨率 768P'}})

    build = video_service.build_video_provider
    monkeypatch.setattr(video_service, 'build_video_provider', lambda connection: build(connection, transport=httpx.MockTransport(reject)))
    body = dict(mode='text_to_video', prompt='云', profile_id=profile['id'], resolution='768p')
    for patch, hint in [({'resolution': '1080p'}, '768p'), ({'duration_sec': 25}, '时长'),
                        ({'aspect_ratio': '9:16'}, '比例'), ({'with_audio': True}, '音频'), ({'motion_level': 'gentle'}, '运动')]:
        task_id = str(uuid4())
        response = client.post('/video-studio/generate', json={**body, **patch, 'request_id': task_id})
        assert response.status_code == 400 and hint in response.json()['detail']
        assert client.get(f'/video-studio/tasks/{task_id}').status_code == 404
    assert not sent
    valid = {**body, 'request_id': str(uuid4())}
    assert client.post('/video-studio/generate', json=valid).status_code == 202
    task = _wait_until_settled(client, valid['request_id'])
    assert task['resolution'] == '768p' and task['status'] == 'failed'
    assert '尺寸传参方式' in task['error']
    assert client.post('/video-studio/generate', json=valid).json()['id'] == task['id']
    assert len(sent) == 1 and b'name="size"' not in sent[0] and b'name="resolution"' not in sent[0]


def test_video_generation_lifecycle_files_archive_and_delete(video_client, monkeypatch):
    client, profiles = video_client
    poll_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal poll_calls
        if request.method == "POST" and str(request.url).endswith("/videos"):
            return httpx.Response(200, json={"id": "up-1", "status": "queued"})
        if request.method == "GET" and str(request.url).endswith("/videos/up-1"):
            poll_calls += 1
            if poll_calls < 2:
                return httpx.Response(200, json={"id": "up-1", "status": "in_progress", "progress": 60})
            return httpx.Response(200, json={"id": "up-1", "status": "completed"})
        if request.method == "GET" and str(request.url).endswith("/videos/up-1/content"):
            return httpx.Response(200, content=_FAKE_MP4, headers={"Content-Type": "video/mp4"})
        return httpx.Response(404)

    real_build = video_service.build_video_provider
    monkeypatch.setattr(
        video_service,
        "build_video_provider",
        lambda connection: real_build(connection, transport=httpx.MockTransport(handler)),
    )

    preview = client.post("/agent/model-selection/preview", json={"purpose": "video"})
    assert preview.status_code == 200
    assert preview.json()["eligible"] is True
    assert preview.json()["profile_id"] == profiles["external"]

    req_id = str(uuid4())
    payload = {
        "request_id": req_id,
        "mode": "text_to_video",
        "prompt": "城市夜景航拍延时",
        "negative_prompt": "blur",
        "profile_id": profiles["external"],
        "aspect_ratio": "16:9",
        "duration_sec": 5,
        "resolution": "720p",
        "with_audio": False,
        "seed": "77",
    }
    created = client.post("/video-studio/generate", json=payload)
    assert created.status_code == 202
    assert created.json()["id"] == req_id
    assert created.json()["serviceName"] == "外部视频服务"

    # Idempotent replay returns existing task; conflicting params return 409
    assert client.post("/video-studio/generate", json=payload).status_code == 202
    conflict = client.post("/video-studio/generate", json={**payload, "prompt": "修改后的描述"})
    assert conflict.status_code == 409

    settled = _wait_until_settled(client, req_id)
    assert settled["status"] == "done" and settled["progress"] == 100

    # Video stream, thumbnail, CSP media-src, no-store headers
    file_resp = client.get(f"/video-studio/tasks/{req_id}/file")
    assert file_resp.status_code == 200
    assert file_resp.content == _FAKE_MP4
    partial = client.get(f"/video-studio/tasks/{req_id}/file", headers={"Range": "bytes=4-11"})
    assert partial.status_code == 206
    assert partial.headers["content-range"] == f"bytes 4-11/{len(_FAKE_MP4)}"
    assert partial.content == _FAKE_MP4[4:12]
    assert file_resp.headers["cache-control"] == "no-store"
    assert file_resp.headers["x-content-type-options"] == "nosniff"
    assert "media-src 'self' blob:" in file_resp.headers["content-security-policy"]

    thumb_resp = client.get(f"/video-studio/tasks/{req_id}/thumbnail")
    assert thumb_resp.status_code == 200
    assert thumb_resp.headers["content-type"] == "image/webp"

    # Archive into library works & idempotency
    archived = client.post(f"/video-studio/works/{req_id}")
    assert archived.status_code == 200
    work_id = archived.json()["id"]
    assert client.post(f"/video-studio/works/{req_id}").json()["id"] == work_id
    assert client.get(f"/video-studio/tasks/{req_id}").json()["archived"] is True
    assert client.get("/video-studio/works").json()["items"][0]["id"] == work_id
    assert client.get(f"/video-studio/works/{work_id}/file").content == _FAKE_MP4
    tail = client.get(f"/video-studio/works/{work_id}/file", headers={"Range": "bytes=-4"})
    assert tail.status_code == 206
    assert tail.content == _FAKE_MP4[-4:]

    # Delete task removes task and refuses request_id replay, while keeping archived work
    assert client.delete(f"/video-studio/tasks/{req_id}").status_code == 204
    assert client.get(f"/video-studio/tasks/{req_id}").status_code == 404
    assert client.post("/video-studio/generate", json=payload).status_code == 409
    assert client.get(f"/video-studio/works/{work_id}/file").status_code == 200


def test_boundary_confirmation_busy_limit_and_history_filters(video_client, monkeypatch):
    client, profiles = video_client
    frame_url = _png_data_url("teal")

    # External image-to-video requires boundary confirmation
    unconfirmed = client.post(
        "/video-studio/generate",
        json={
            "request_id": str(uuid4()),
            "mode": "image_to_video",
            "prompt": "微风吹拂",
            "profile_id": profiles["external"],
            "aspect_ratio": "16:9",
            "duration_sec": 5,
            "resolution": "720p",
            "with_audio": False,
            "first_frame": {"label": "frame.png", "data_url": frame_url, "width": 64, "height": 36},
        },
    )
    assert unconfirmed.status_code == 409
    assert unconfirmed.json()["detail"]["code"] == "video_data_boundary_confirmation_required"

    def hang_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and str(request.url).endswith("/videos"):
            return httpx.Response(200, json={"id": f"job-{uuid4().hex[:6]}", "status": "in_progress"})
        if request.method == "GET":
            return httpx.Response(200, json={"id": "job", "status": "in_progress", "progress": 20})
        if request.method == "DELETE":
            return httpx.Response(204)
        return httpx.Response(404)

    real_build = video_service.build_video_provider
    monkeypatch.setattr(
        video_service,
        "build_video_provider",
        lambda connection: real_build(connection, transport=httpx.MockTransport(hang_handler)),
    )

    t1 = str(uuid4())
    t2 = str(uuid4())
    res1 = client.post(
        "/video-studio/generate",
        json={
            "request_id": t1,
            "mode": "image_to_video",
            "prompt": "局部微动",
            "profile_id": profiles["local"],
            "aspect_ratio": "16:9",
            "duration_sec": 4,
            "resolution": "720p",
            "with_audio": False,
            "first_frame": {"label": "local.png", "data_url": frame_url, "width": 64, "height": 36},
        },
    )
    assert res1.status_code == 202
    assert res1.json()["firstFrame"]["url"].startswith("data:image/webp;base64,")

    res2 = client.post(
        "/video-studio/generate",
        json={
            "request_id": t2,
            "mode": "image_to_video",
            "prompt": "海浪翻涌",
            "profile_id": profiles["external"],
            "aspect_ratio": "16:9",
            "duration_sec": 5,
            "resolution": "720p",
            "with_audio": False,
            "confirm_data_boundary": True,
            "first_frame": {"label": "ext.png", "data_url": frame_url, "width": 64, "height": 36},
        },
    )
    assert res2.status_code == 202

    # Third concurrent task hits MAX_ACTIVE_TASKS=2 busy limit
    res3 = client.post(
        "/video-studio/generate",
        json={
            "request_id": str(uuid4()),
            "mode": "text_to_video",
            "prompt": "第三条任务",
            "profile_id": profiles["local"],
            "aspect_ratio": "16:9",
            "duration_sec": 4,
            "resolution": "720p",
            "with_audio": False,
        },
    )
    assert res3.status_code == 409
    assert res3.json()["detail"]["code"] == "video_studio_busy"

    # Search and filter history
    assert [i["id"] for i in client.get("/video-studio/history", params={"q": "海浪"}).json()["items"]] == [t2]
    assert len(client.get("/video-studio/history", params={"mode": "image_to_video"}).json()["items"]) == 2

    # Cancel active tasks
    assert client.post(f"/video-studio/tasks/{t1}/cancel").json()["status"] == "cancelled"
    assert client.post(f"/video-studio/tasks/{t2}/cancel").json()["status"] == "cancelled"


def test_uncertain_task_recovers_on_status_query(video_client, monkeypatch):
    client, profiles = video_client
    poll_state = {"complete": False}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and str(request.url).endswith("/videos"):
            return httpx.Response(200, json={"id": "up-recover", "status": "in_progress"})
        if request.method == "GET" and str(request.url).endswith("/videos/up-recover"):
            if not poll_state["complete"]:
                return httpx.Response(502, json={"error": {"message": "bad gateway"}})
            return httpx.Response(200, json={"id": "up-recover", "status": "completed"})
        if request.method == "GET" and str(request.url).endswith("/videos/up-recover/content"):
            return httpx.Response(200, content=_FAKE_MP4, headers={"Content-Type": "video/mp4"})
        return httpx.Response(404)

    real_build = video_service.build_video_provider
    monkeypatch.setattr(
        video_service,
        "build_video_provider",
        lambda connection: real_build(connection, transport=httpx.MockTransport(handler)),
    )

    tid = str(uuid4())
    res = client.post(
        "/video-studio/generate",
        json={
            "request_id": tid,
            "mode": "text_to_video",
            "prompt": "断点恢复测试",
            "profile_id": profiles["external"],
            "aspect_ratio": "16:9",
            "duration_sec": 5,
            "resolution": "720p",
            "with_audio": False,
        },
    )
    assert res.status_code == 202
    uncertain = _wait_until_settled(client, tid)
    assert uncertain["status"] == "uncertain"

    # Now upstream completes; user queries task status manually
    poll_state["complete"] = True
    recovered = client.get(f"/video-studio/tasks/{tid}")
    assert recovered.status_code == 200
    assert recovered.json()["status"] == "done"
    assert client.get(f"/video-studio/tasks/{tid}/file").content == _FAKE_MP4


def test_resumed_polling_gets_new_timeout_window(tmp_path, monkeypatch):
    db_file = tmp_path / "resume.db"
    initialize_workspace(db_file)
    monkeypatch.setattr(video_service, "POLL_INTERVAL_SECONDS", 0)
    provider = AsyncMock()
    provider.poll_video.return_value.status = "cancelled"
    asyncio.run(video_service._poll_until_settled(
        str(uuid4()), provider, "original-job", "16:9", None, db_file,
        time.monotonic(), initial_elapsed=int(video_service.MAX_POLL_SECONDS) + 1,
    ))
    provider.poll_video.assert_awaited_once_with("original-job")


def test_reference_video_validation_and_submission(video_client, monkeypatch):
    client, profiles = video_client
    buffer = BytesIO()
    with av.open(buffer, 'w', format='mp4') as container:
        stream = container.add_stream('mpeg4', rate=1)
        stream.width, stream.height = 720, 1280
        frame = av.VideoFrame.from_image(Image.new('RGB', (720, 1280), 'blue'))
        for packet in [*stream.encode(frame), *stream.encode()]:
            container.mux(packet)
    data_url = 'data:video/mp4;base64,' + base64.b64encode(buffer.getvalue()).decode()
    body = dict(request_id=str(uuid4()), mode='image_to_video', prompt='雨天', profile_id=profiles['external'],
                duration_sec=5, resolution='1080p', reference_video=data_url)
    submit = '/video-studio/generate'
    assert client.post(submit, json=body).status_code == 400
    connection = video_service.resolve_purpose_connection('video', profile_id=profiles['external'])
    connection['video_options'].update(supportsReferenceVideo=True, resolutions=['1080p'], durations=[5])
    monkeypatch.setattr(video_service, 'resolve_purpose_connection', lambda *args, **kwargs: connection)
    assert client.post(submit, json={**body, 'reference_video': 'data:video/mp4;base64,AAAA'}).status_code == 400
    assert client.post(submit, json=body).status_code == 409
    received = []

    async def capture(task_id, connection, params, db_path):
        received.append(params.reference_video)

    monkeypatch.setattr(video_service, '_run_video_task', capture)
    body['confirm_data_boundary'] = True
    result = client.post(submit, json=body)
    assert result.status_code == 202
    assert result.json()['aspectRatio'] == '9:16'
    assert result.json()['durationSec'] == 1
    assert client.post(submit, json=body).status_code == 202
    assert received == [buffer.getvalue()]


@pytest.mark.parametrize('model, url, ratio, hint', [
    ('sora-2', 'https://api.openai.com/v1', '16:9', '停用'),
    ('gen4.5', 'https://api.dev.runwayml.com/v1', '21:9', '比例'),
])
def test_invalid_official_video_request_is_not_queued(video_client, model, url, ratio, hint):
    client, _ = video_client
    service = create_model_connection({'name': model, 'api_key': 'test', 'model_base_url': url,
                                       'model_protocol': 'auto', 'model_name': model})
    profile = next(p for p in get_model_catalog()['profiles'] if p['connection_id'] == service['id'])
    task_id = str(uuid4())
    response = client.post('/video-studio/generate', json={
        'request_id': task_id, 'mode': 'text_to_video', 'profile_id': profile['id'], 'prompt': '云',
        'aspect_ratio': ratio, 'duration_sec': 4,
    })
    assert response.status_code == 400 and hint in response.json()['detail']
    assert client.get(f'/video-studio/tasks/{task_id}').status_code == 404


def test_workspace_upgrade_from_v54_creates_video_studio_tables(tmp_path: Path):
    db_file = tmp_path / "upgrade.db"
    initialize_workspace(db_file)
    with connect(db_file) as conn:
        assert conn.execute("SELECT MAX(version) FROM schema_migrations").fetchone()[0] == DB_SCHEMA_VERSION
        conn.execute("DELETE FROM schema_migrations WHERE version = 55")
        conn.execute("INSERT OR IGNORE INTO schema_migrations(version, name) VALUES (54, 'work_item_states')")
        conn.execute("DROP TABLE video_studio_works")
        conn.execute("DROP TABLE video_studio_tasks")
        conn.execute("DROP TABLE video_studio_deleted_requests")

    initialize_workspace(db_file)
    with connect(db_file) as conn:
        tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"video_studio_tasks", "video_studio_deleted_requests", "video_studio_works"} <= tables
        assert conn.execute("SELECT MAX(version) FROM schema_migrations").fetchone()[0] == DB_SCHEMA_VERSION
