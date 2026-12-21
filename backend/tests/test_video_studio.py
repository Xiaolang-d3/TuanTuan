import asyncio
import io
from unittest.mock import AsyncMock

import av
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from api_client import register_authenticated_client
from app.jobs.service import job_service
from app.jobs.worker import JobWorker
from app.main import app
from app.video import providers, service
from test_model_catalog_api import client  # noqa: F401


@pytest.fixture
def request_data(client, monkeypatch):
    monkeypatch.setitem(job_service.handlers, service.KIND, service.generate_video)
    response = client.post("/agent/model-connections", json={
        "name": "Veo", "model_base_url": "https://generativelanguage.googleapis.com/v1beta",
        "api_key": "synthetic-video-key", "model_protocol": "auto", "model_name": "veo-3.1-generate-preview",
    })
    assert response.status_code == 200, response.text
    options = client.get("/video-studio/options")
    assert "synthetic-video-key" not in options.text
    model = options.json()["models"][0]
    assert options.json()["default_profile_id"] == model["profile_id"]
    variant = next(item for item in model["variants"] if item["mode"] == "text")
    return {**variant, "profile_id": model["profile_id"], "prompt": "海边日落", "idempotency_key": "video-test"}


def _work(client):
    user_id = client.get("/auth/me").json()["user"]["id"]
    return asyncio.run(JobWorker(job_service).run_once(user_id))


async def _finish(connection, remote_id, output):
    assert remote_id == "remote-one"
    with av.open(str(output), "w", format="mp4") as container:
        stream = container.add_stream("mpeg4", rate=24)
        stream.width, stream.height = 96, 64
        frame = av.VideoFrame.from_image(Image.new("RGB", (96, 64), "red"))
        for packet in [*stream.encode(frame), *stream.encode()]:
            container.mux(packet)
    return True


def test_video_resume_publish_isolation_and_idempotency(client, request_data, monkeypatch):
    submit = AsyncMock(return_value="remote-one")
    monkeypatch.setattr(providers, "submit", submit)
    monkeypatch.setattr(providers, "poll", AsyncMock(side_effect=TimeoutError("private-url")))
    path = "/video-studio/generate"
    first = client.post(path, data=request_data)
    assert first.status_code == 202, first.text
    assert client.post(path, data=request_data).json() == first.json()
    assert client.post(path, data={**request_data, "prompt": "new"}).status_code == 409
    job_id = first.json()["id"]
    assert _work(client)["status"] == "interrupted"
    retry = client.post(f"/video-studio/{job_id}/retry", json={"idempotency_key": "retry"})
    assert retry.json()["id"] == job_id
    monkeypatch.setattr(providers, "poll", _finish)
    job = _work(client)
    assert job["status"] == "succeeded", job["error"]
    assert "synthetic-video-key" not in str(job)
    submit.assert_awaited_once()
    history = client.get("/video-studio/history")
    assert "private-url" not in history.text and "remote-one" not in history.text
    item, = history.json()["items"]
    assert item["error"] == "" and item["filename"].endswith(".mp4")
    url = f"/video-studio/tasks/{job_id}"
    artifact = f"/artifacts/{item['artifact_id']}/versions/{item['version']}/file"
    assert client.get(url).json() == item
    assert client.get(url + "/thumbnail").content.startswith(b"\xff\xd8")
    assert client.get(artifact).content[4:8] == b"ftyp"
    assert TestClient(app).get(url).status_code == 401
    with register_authenticated_client(app, "other-video@example.com") as other:
        for target in (url, url + "/thumbnail", artifact):
            assert other.get(target).status_code == 404
        assert other.get("/video-studio/history").json() == {"items": []}


def test_video_resume_never_resubmits_after_credential_change(client, request_data, monkeypatch):
    from app.secret_store import SecretStoreUnavailable

    submit = AsyncMock(return_value="remote-one")
    monkeypatch.setattr(providers, "submit", submit)
    monkeypatch.setattr(providers, "poll", AsyncMock(side_effect=TimeoutError()))
    job_id = client.post("/video-studio/generate", data=request_data).json()["id"]
    assert _work(client)["status"] == "interrupted"
    retry = f"/video-studio/{job_id}/retry"
    assert client.post(retry, json={"idempotency_key": "resume"}).status_code == 202

    def unavailable(*, selection):
        raise SecretStoreUnavailable("private")

    monkeypatch.setattr(service, "get_profile_connection", unavailable)
    job = _work(client)
    assert job["status"] == "interrupted" and "private" not in job["error"]
    assert job["checkpoint"] == {"remote_id": "remote-one"}
    submit.assert_awaited_once()


def test_reference_video_decodes_mp4_and_rejects_fake_or_small_input():
    for width in (96, 1280):
        buffer = io.BytesIO()
        with av.open(buffer, "w", format="mp4") as container:
            stream = container.add_stream("mpeg4", rate=24)
            stream.width, stream.height = width, 720
            frame = av.VideoFrame.from_image(Image.new("RGB", (width, 720), "blue"))
            for packet in [*stream.encode(frame), *stream.encode()]:
                container.mux(packet)
        if width == 96:
            with pytest.raises(ValueError, match="宽高"):
                service.reference_metadata(buffer.getvalue(), "video")
            continue
        assert service.reference_metadata(buffer.getvalue(), "video")["mime"] == "video/mp4"
    with pytest.raises(ValueError):
        service.reference_metadata(b"fakeftyp", "video")


def test_video_unknown_submission_cannot_replay(client, request_data, monkeypatch):
    monkeypatch.setattr(providers, "submit", AsyncMock(side_effect=TimeoutError("private")))
    job_id = client.post("/video-studio/generate", data=request_data).json()["id"]
    assert _work(client)["status"] == "interrupted"
    item = client.get(f"/video-studio/tasks/{job_id}").json()
    assert not item["retryable"] and "private" not in item["error"]
    assert client.post(f"/video-studio/{job_id}/retry", json={"idempotency_key": "retry"}).status_code == 409
    assert client.post(f"/jobs/{job_id}/resume").status_code == 409


def test_video_reference_validation_failure_retry_and_cancel(client, request_data, monkeypatch):
    path = "/video-studio/generate"
    assert client.post("/jobs", json={"kind": service.KIND, "request": {}, "idempotency_key": "forge"}).status_code == 409
    assert client.post(path, data={**request_data, "duration": 999}).status_code == 422
    variants = client.get("/video-studio/options").json()["models"][0]["variants"]
    data = {**request_data, **next(item for item in variants if item["mode"] == "image")}
    assert client.post(path, data=data).status_code == 422
    assert client.post(path, data=data, files={"file": ("a.png", b"not image")}).status_code == 422
    image = io.BytesIO()
    Image.new("RGB", (32, 32)).save(image, format="PNG")
    submit = AsyncMock(side_effect=providers.VideoRejected("生成失败"))
    monkeypatch.setattr(providers, "submit", submit)
    job_id = client.post(path, data=data, files={"file": ("a.png", image.getvalue())}).json()["id"]
    assert _work(client)["status"] == "failed"
    assert submit.await_args.args[2].read_bytes() == image.getvalue()
    retry = f"/video-studio/{job_id}/retry"
    second = client.post(retry, json={"idempotency_key": "retry"}).json()
    assert second["id"] != job_id
    assert client.post(retry, json={"idempotency_key": "retry"}).json() == second
    assert client.post(f"/jobs/{second['id']}/cancel").json()["status"] == "cancelled"
    assert _work(client) is None
