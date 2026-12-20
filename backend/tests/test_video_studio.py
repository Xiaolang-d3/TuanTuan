from __future__ import annotations

import base64

import httpx
import pytest

from app.db import init_db
from app.models.video_adapters import VideoStatus, VideoSubmission
from app.workspace import use_workspace


class FakeVideoProvider:
    name = "fake-video"

    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.submissions = 0

    async def submit(self, payload):
        self.submissions += 1
        if self.fail:
            from app.models.video_adapters import VideoProviderError
            raise VideoProviderError("测试 provider 拒绝请求")
        return VideoSubmission(f"provider-{self.submissions}", "queued")

    async def status(self, provider_job_id: str):
        return VideoStatus("ready", "data:video/mp4;base64," + base64.b64encode(b"fake-video").decode())


def app_transport():
    from fastapi import FastAPI
    from app.api.video_studio import router

    app = FastAPI()
    app.include_router(router)
    return httpx.ASGITransport(app=app)


@pytest.mark.anyio
@pytest.mark.parametrize("anyio_backend", ["asyncio"])
async def test_video_generation_is_idempotent_recoverable_and_downloadable(tmp_path, monkeypatch):
    from app import video_studio

    provider = FakeVideoProvider()
    monkeypatch.setattr(video_studio, "get_video_provider", lambda: provider)
    with use_workspace(41, tmp_path / "owner"):
        init_db()
        async with httpx.AsyncClient(transport=app_transport(), base_url="http://test") as client:
            project = (await client.post("/video-studio/projects", json={"title": "第一支视频"})).json()
            shot = (await client.post(f"/video-studio/projects/{project['id']}/shots", json={"prompt": "海边的狗迎风奔跑", "mode": "text-to-video"})).json()
            first = await client.post("/video-studio/generate", json={"shot_id": shot["id"], "request_id": "request-1"})
            assert first.status_code == 202
            replay = await client.post("/video-studio/generate", json={"shot_id": shot["id"], "request_id": "request-1"})
            assert replay.status_code == 202
            assert replay.json()["id"] == first.json()["id"]
            assert provider.submissions == 1
            completed = await client.get(f"/video-studio/tasks/{first.json()['id']}/completion")
            assert completed.status_code == 200
            task = completed.json()
            assert task["status"] == "ready"
            assert task["video_asset_id"]
            media = await client.get(f"/video-studio/assets/{task['video_asset_id']}/file")
            assert media.status_code == 200 and media.content == b"fake-video"
            assert (await client.get("/video-studio/history")).json()["items"][0]["status"] == "ready"
        with use_workspace(42, tmp_path / "other"):
            init_db()
            async with httpx.AsyncClient(transport=app_transport(), base_url="http://test") as other:
                assert (await other.get("/video-studio/projects")).json()["items"] == []


@pytest.mark.anyio
@pytest.mark.parametrize("anyio_backend", ["asyncio"])
async def test_video_provider_failure_is_persisted_and_retry_keeps_prompt(tmp_path, monkeypatch):
    from app import video_studio

    provider = FakeVideoProvider(fail=True)
    monkeypatch.setattr(video_studio, "get_video_provider", lambda: provider)
    with use_workspace(43, tmp_path / "owner"):
        init_db()
        async with httpx.AsyncClient(transport=app_transport(), base_url="http://test") as client:
            project = (await client.post("/video-studio/projects", json={"title": "失败重试"})).json()
            shot = (await client.post(f"/video-studio/projects/{project['id']}/shots", json={"prompt": "保留这句描述", "mode": "text-to-video"})).json()
            response = await client.post("/video-studio/generate", json={"shot_id": shot["id"], "request_id": "request-fail"})
            assert response.status_code == 502
            failed = (await client.get("/video-studio/history")).json()["items"][0]
            assert failed["status"] == "failed" and failed["prompt"] == "保留这句描述"
            retry = await client.post(f"/video-studio/tasks/{failed['id']}/retry", json={})
            assert retry.status_code == 502
            persisted = (await client.get(f"/video-studio/tasks/{failed['id']}")).json()
            assert persisted["retry_count"] == 1 and persisted["prompt"] == "保留这句描述"
