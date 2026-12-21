import asyncio
import json

import httpx
import pytest

from app.video import providers


_CDN = "https://cdn.example.com/result.mp4"
_MP4 = b"\0\0\0\x18ftypmp42" + b"\0" * 12


def _profile(model, base):
    return {"model_name": model, "model_base_url": "https://" + base, "api_key": "example"}


def _mock(monkeypatch, handler):
    monkeypatch.setattr(providers, "PublicModelTransport", lambda: httpx.MockTransport(handler))
    monkeypatch.setattr(providers, "_DownloadTransport", lambda: httpx.MockTransport(handler))


def test_models_require_exact_host_and_supported_combination():
    model = "veo-3.1-generate-preview"
    profile = _profile(model, "generativelanguage.googleapis.com/v1beta")
    variants = providers.capabilities(profile)["variants"]
    assert all(v["duration"] == 8 for v in variants if v["resolution"] == "1080p")
    assert providers.capabilities(dict(profile, model_name=model + "-unknown")) is None
    assert providers.capabilities(dict(profile, connection_effective_base_url="https://fake.example")) is None
    assert providers.capabilities(_profile("gen4.5", "api.dev.runwayml.com.evil.example")) is None
    assert providers.capabilities(_profile("ray-2", "api.openai.com/v1")) is None


@pytest.mark.parametrize("model,base,mode,endpoint,submitted,waiting,completed", [
    ("veo-3.1-generate-preview", "generativelanguage.googleapis.com/v1beta", "image",
     "/v1beta/models/veo-3.1-generate-preview:predictLongRunning",
     {"name": "models/veo-3.1-generate-preview/operations/test"}, {"done": False},
     {"done": True, "response": {"generateVideoResponse": {"generatedSamples": [{"video": {"uri": _CDN}}]}}}),
    ("sora-2", "api.openai.com/v1", "image", "/v1/videos", {"id": "test"},
     {"status": "in_progress"}, {"status": "completed"}),
    ("klingO3_pro", "api.dev.runwayml.com/v1", "video", "/v1/video_to_video", {"id": "test"},
     {"status": "RUNNING"}, {"status": "SUCCEEDED", "output": [_CDN]}),
    ("gen4.5", "api.dev.runwayml.com", "text", "/v1/text_to_video", {"id": "test"},
     {"status": "PENDING"}, {"status": "SUCCEEDED", "output": [_CDN]}),
    ("kling-v2-6", "api-singapore.klingai.com/v1", "image", "/image-to-video/kling-2.6",
     {"code": 0, "data": {"id": "test"}}, {"data": [{"status": "processing"}]},
     {"data": [{"status": "succeeded", "outputs": [{"type": "video", "url": _CDN}]}]}),
    ("ray-2", "api.lumalabs.ai/dream-machine/v1", "text", "/dream-machine/v1/generations/video",
     {"id": "test"}, {"state": "dreaming"}, {"state": "completed", "assets": {"video": _CDN}}),
])
def test_generate(monkeypatch, tmp_path, model, base, mode, endpoint, submitted, waiting, completed):
    profile = _profile(model, base)
    reference = tmp_path / "reference" if mode != "text" else None
    if reference:
        reference.write_bytes(b"file")
    output = tmp_path / "video.mp4"
    variant = next(v for v in providers.capabilities(profile)["variants"] if v["mode"] == mode)
    statuses = iter([waiting, completed])

    def respond(request):
        if request.url.host == "cdn.example.com":
            assert "authorization" not in request.headers and "x-goog-api-key" not in request.headers
            if request.method == "POST":
                assert b'filename="reference.mp4"' in request.content and b"signed" in request.content
                return httpx.Response(204)
            return httpx.Response(200, content=_MP4)
        if model.startswith("veo"):
            assert request.headers["x-goog-api-key"] == "example"
        if not model.startswith("veo"):
            assert request.headers["authorization"] == "Bearer example"
        if request.url.path == "/v1/uploads":
            assert json.loads(request.content) == {"filename": "reference.mp4", "type": "ephemeral"}
            return httpx.Response(200, json={"uploadUrl": "https://cdn.example.com/upload",
                                             "fields": {"key": "signed"}, "runwayUri": "runway://reference"})
        if request.method == "POST":
            assert request.url.path == endpoint
            if model == "sora-2":
                assert b"1280x720" in request.content and b'filename="reference.png"' in request.content
                return httpx.Response(200, json=submitted)
            data = json.loads(request.content)
            if model.startswith("veo"):
                assert data["instances"][0]["image"]["bytesBase64Encoded"] == "ZmlsZQ=="
            if mode == "video":
                assert data == {"model": model, "promptText": "sea", "promptVideo": "runway://reference"}
            if model == "gen4.5":
                assert data["ratio"] == "1280:720" and data["duration"] == 2
            if model == "kling-v2-6":
                assert data["contents"][1] == {"type": "first_frame", "url": "ZmlsZQ=="}
                assert "aspect_ratio" not in data["settings"]
            if model == "ray-2":
                assert data["duration"] == "5s"
            return httpx.Response(200, json=submitted)
        if request.url.path == "/v1/videos/test/content":
            return httpx.Response(302, headers={"location": _CDN})
        assert "test" in str(request.url)
        return httpx.Response(200, json=next(statuses))

    _mock(monkeypatch, respond)
    mime = "video/mp4" if mode == "video" else "image/png"
    task = asyncio.run(providers.submit(profile, dict(variant, prompt="sea"), reference, mime))
    assert not asyncio.run(providers.poll(profile, task, output))
    assert not output.exists()
    assert asyncio.run(providers.poll(profile, task, output))
    assert output.read_bytes() == _MP4


@pytest.mark.parametrize("code,error", [(400, providers.VideoRejected), (401, providers.VideoRejected),
                                        (408, httpx.HTTPStatusError), (502, httpx.HTTPStatusError)])
def test_submission_rejection_distinct_from_unknown_outcome(monkeypatch, code, error):
    profile = _profile("gen4.5", "api.dev.runwayml.com/v1")
    request = dict(providers.capabilities(profile)["variants"][0], prompt="sea")
    _mock(monkeypatch, lambda _: httpx.Response(code, text="sensitive upstream details"))
    with pytest.raises(error) as caught:
        asyncio.run(providers.submit(profile, request, None, ""))
    assert "sensitive" not in str(caught.value)


def test_failed_and_invalid_tasks(monkeypatch, tmp_path):
    profile = _profile("gen4.5", "api.dev.runwayml.com/v1")
    output = tmp_path / "video.mp4"
    _mock(monkeypatch, lambda _: httpx.Response(200, json={"status": "FAILED", "failure": "sensitive"}))
    with pytest.raises(providers.VideoRejected) as caught:
        asyncio.run(providers.poll(profile, "test", output))
    assert "sensitive" not in str(caught.value)
    with pytest.raises(ValueError):
        asyncio.run(providers.poll(profile, "../../other", output))
    assert not output.exists()


@pytest.mark.parametrize("target", ["https://127.0.0.1/", "http://cdn.example.com/result", "https://[::1]/"])
def test_disallow_nonpublic_redirects(monkeypatch, tmp_path, target):
    def redirect(request):
        assert str(request.url) == _CDN
        return httpx.Response(302, headers={"location": target})

    _mock(monkeypatch, redirect)
    with pytest.raises(ValueError):
        asyncio.run(providers._download(_CDN, {}, tmp_path / "video.mp4"))


def test_redirect_limit(monkeypatch, tmp_path):
    _mock(monkeypatch, lambda _: httpx.Response(302, headers={"location": _CDN}))
    with pytest.raises(ValueError, match="跳转次数"):
        asyncio.run(providers._download(_CDN, {}, tmp_path / "video.mp4"))


@pytest.mark.parametrize("body,limit", [(b"not an mp4 file", 100), (b"", 100), (_MP4, 20)])
def test_download_rejects_invalid_or_oversized_payloads(monkeypatch, tmp_path, body, limit):
    monkeypatch.setattr(providers, "_MAX_VIDEO", limit)
    _mock(monkeypatch, lambda _: httpx.Response(200, content=body, headers={"Content-Length": "0"}))
    with pytest.raises(providers.VideoRejected):
        asyncio.run(providers._download(_CDN, {}, tmp_path / "video.mp4"))
