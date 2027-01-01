"""Unit tests for OpenAI Videos and Gemini Veo async providers and wire routing."""
from __future__ import annotations

import base64
import json

import httpx
import pytest

from app.model_protocol import is_video_generation_model, video_wire_protocol
from app.models.selection import supported_purposes
from app.models.video_options import resolve_video_options, validate_video_override
from app.models.video_providers import (
    GeminiVeoProvider,
    OpenAIVideosProvider,
    VideoFrameInput,
    VideoGenerationParams,
    VideoRequestError,
    build_video_provider,
)

_GATEWAY = 'https://video.fastaitoken.com/v1'
_KLING_TIME = 'kling-4.0-time'
_HSEEDANCE = 'hseedance-2.0-lite-time'
_MAIN = 'https://www.fastaitoken.com/v1'


@pytest.mark.parametrize('model', [
    'kling-2.5-time', 'kling-3.0-audio-time', _KLING_TIME, _HSEEDANCE,
])
def test_fastaitoken_shared_options_match_direct_gateway(model):
    direct = resolve_video_options(model, {}, None, _GATEWAY)
    shared = resolve_video_options(model, {'video': {'durations': [2]}}, None, _MAIN)
    assert shared == {**direct, 'requiresFastAITokenGateway': True}
    assert not direct.get('unavailableReason')
    assert bool(direct.get('supportsOmni')) == (model == _HSEEDANCE)


@pytest.mark.parametrize('model', ['kling-3.0-time', 'seedance-2.6-time'])
def test_fastaitoken_direct_only_models_keep_main_site_behavior(model):
    assert resolve_video_options(model, {}, None, _MAIN) == resolve_video_options(model, {}, None, _MAIN, personal=False)
    direct = resolve_video_options(model, {}, None, _GATEWAY)
    assert direct['publicMediaUpload'] and not direct.get('unavailableReason')


def test_builtin_models_carry_display_names_and_others_keep_api_names():
    for base in (_MAIN, _GATEWAY, 'https://other.example.test/v1'):
        assert resolve_video_options(_HSEEDANCE, {}, None, base)['displayName'] == 'H-Seedance 2.0 Lite'
    assert resolve_video_options('kling-3.0-audio-time', {}, None, _GATEWAY)['displayName'] == '可灵 3.0 有声'
    assert resolve_video_options('veo3.1-time', {}, None, _GATEWAY)['displayName'] == 'Veo 3.1'
    assert 'displayName' not in resolve_video_options('kling-v2-6', {}, None, 'https://api-beijing.klingai.com')
    assert 'displayName' not in resolve_video_options('other', {}, None)


def test_fastaitoken_hseedance_options_and_unconfirmed_veo():
    options = resolve_video_options(_HSEEDANCE, {}, None, _MAIN)
    assert options['durations'] == list(range(4, 16))
    assert options['resolutions'] == ['768p', '480p', '1080p', '2k', '4k']
    assert options['aspectRatios'] == ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']
    assert options['supportsEndFrame'] and options['followsFirstFrame'] and not options['supportsAudio']
    for base in (_MAIN, _GATEWAY):
        veo = resolve_video_options('veo3.1-time', {}, None, base)
        assert 'veo3.1-time' in veo['unavailableReason'] and not veo.get('requiresFastAITokenGateway')
    assert not resolve_video_options('veo3.1-time', {}, None, _MAIN, personal=False).get('unavailableReason')
    assert not resolve_video_options('veo3.1-time', {}, None, 'https://other.example.test/v1').get('unavailableReason')


def test_fastaitoken_shared_service_options():
    base = 'https://www.fastaitoken.com/v1'
    options = resolve_video_options('kling-2.5-time', {}, None, base)
    assert options['durations'] == [5] and options['requiresFastAITokenGateway']
    for other in (base + '/tenant', 'http://www.fastaitoken.com/v1', 'https://www.fastaitoken.com.example.test/v1'):
        assert not resolve_video_options(_KLING_TIME, {}, None, other).get('requiresFastAITokenGateway')
    assert not resolve_video_options('unknown', {}, None, base).get('requiresFastAITokenGateway')
    assert not resolve_video_options(_KLING_TIME, {}, None, base, personal=False).get('requiresFastAITokenGateway')
    forged = {'video_options': {'requiresFastAITokenGateway': True, 'supportsOmni': True}}
    options = resolve_video_options(_HSEEDANCE, {}, forged, 'https://other.example.test/v1')
    assert not options.get('requiresFastAITokenGateway') and not options.get('supportsOmni')


def test_fastaitoken_options_and_host_boundary():
    for base in (_GATEWAY, 'https://video.fastaitoken.com/'):
        assert video_wire_protocol(_KLING_TIME, 'auto', base) == 'fastaitoken'
        assert video_wire_protocol(_KLING_TIME, 'openai', base) == 'fastaitoken'
    for base in ('https://video.fastaitoken.com.example.test', 'https://other.example.test/v1'):
        assert video_wire_protocol(_KLING_TIME, 'auto', base) == 'openai_videos'
    assert video_wire_protocol(_KLING_TIME, 'auto', _GATEWAY + '/tenant') is None
    options = resolve_video_options(_KLING_TIME, {'video': {'durations': [2]}}, None, _GATEWAY)
    assert options['durations'] == list(range(3, 31))
    assert options['nativeAudio'] and options['followsFirstFrame'] and options['supportsEndFrame']
    assert options['publicMediaUpload'] and not options['supportsMotionLevel']
    assert resolve_video_options('unknown', {}, None, _GATEWAY)['unavailableReason']
    basic = resolve_video_options('kling-2.5-time', {}, None, _GATEWAY)
    assert basic['durations'] == [5] and basic['endFrameResolution'] == '1080p'
    for name, audio in [('kling-3.0-time', False), ('kling-3.0-audio-time', True)]:
        model = resolve_video_options(name, {}, None, _GATEWAY)
        assert model['durations'] == list(range(3, 16)) and model['nativeAudio'] is audio


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
async def test_fastaitoken_seedance_audio_and_timeout():
    name = 'seedance-2.6-time'
    options = resolve_video_options(name, {}, None, _GATEWAY)
    assert options['supportsAudio'] and '4k' in options['resolutions']
    assert options['durations'] == list(range(4, 31))
    sent = []

    def handle(request):
        sent.append(json.loads(request.content)['generate_audio'])
        return httpx.Response(202, json={'id': 'accepted', 'status': 'processing'})

    connection = dict(model_name=name, model_base_url=_GATEWAY, api_key='fixture')
    async with build_video_provider(connection, transport=httpx.MockTransport(handle)) as provider:
        assert provider.poll_timeout_seconds == 3600
        for audio in (True, False):
            await provider.create_video(VideoGenerationParams(mode='text_to_video', prompt='云', with_audio=audio))
    assert sent == [True, False]


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
@pytest.mark.parametrize('count, mode', [(0, 'text_to_video'), (1, 'image_to_video'), (2, 'first_last_frame')])
@pytest.mark.parametrize('model, duration', [(_KLING_TIME, 3), ('kling-3.0-audio-time', 15), ('kling-2.5-time', 5), (_HSEEDANCE, 4)])
async def test_fastaitoken_lifecycle(count, mode, model, duration):
    urls = []
    calls = []

    def gateway(request):
        path = request.url.path
        calls.append(path)
        if request.url.host == 'media.example.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=b'clip', headers={'content-type': 'video/mp4'})
        assert request.headers['authorization'] == 'Bearer fixture'
        if path == '/api/v1/uploads':
            assert b'name="file"' in request.content
            assert [b'first-bytes', b'last-bytes'][len(urls)] in request.content
            urls.append(f'https://video.fastaitoken.com/uploads/{len(urls)}.png')
            return httpx.Response(200, json={'url': urls[-1]})
        if path == '/v1/videos/generations':
            assert request.headers['idempotency-key'] == 'local-job'
            assert request.headers['content-type'] == 'application/json'
            assert json.loads(request.content) == {
                'model': model, 'prompt': '海面', 'duration': duration, 'resolution': '1080p', 'mode': mode,
                **({'images': urls} if count else {'ratio': '9:16'}),
            }
            return httpx.Response(202, json={'task_id': 'remote', 'status': 'processing'})
        assert path == '/v1/videos/remote'
        return httpx.Response(200, json={'status': 'completed', 'result_url': 'https://media.example.test/clip'})

    connection = dict(model_name=model, model_base_url=_GATEWAY, api_key='fixture')
    async with build_video_provider(connection, transport=httpx.MockTransport(gateway)) as provider:
        params = VideoGenerationParams(
            mode='image_to_video' if count else 'text_to_video', prompt='海面', request_id='local-job',
            aspect_ratio='9:16', resolution='1080p', duration_sec=duration,
            first_frame=VideoFrameInput(b'first-bytes', 'image/png') if count else None,
            last_frame=VideoFrameInput(b'last-bytes', 'image/png') if count == 2 else None,
        )
        job = await provider.create_video(params)
        result = await provider.poll_video(job.job_id)
        assert result.status == 'done'
        assert (await provider.download_video(job.job_id, result.download_url))[0] == b'clip'
    assert calls == ['/api/v1/uploads'] * count + ['/v1/videos/generations', '/v1/videos/remote', '/clip']


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
@pytest.mark.parametrize('http_status, code, hint', [
    (401, 'invalid_api_key', '密钥'), (403, 'api_key_ip_restricted', 'IP'),
    (403, 'api_key_group_unavailable', '分组'), (402, 'insufficient_balance', '余额'),
    (429, 'subscription_quota_exceeded', '额度'), (202, 'unsupported_mode', '模式'),
    (400, 'invalid_audio_count', '音频数量'), (400, 'invalid_video_count', '视频数量'),
    (400, 'invalid_audio_url', '参考音频'), (400, 'invalid_video_url', '参考视频'),
])
async def test_fastaitoken_rejected_without_sensitive_detail(http_status, code, hint):
    def reject(request):
        payload = {'error': {'code': code, 'message': 'private'}}
        if http_status == 202:
            payload = dict(status='failed', id='rejected', error_code=code, error_hint='private')
        return httpx.Response(http_status, json=payload)

    connection = dict(model_name=_KLING_TIME, model_base_url=_GATEWAY, api_key='fixture')
    async with build_video_provider(connection, transport=httpx.MockTransport(reject)) as provider:
        with pytest.raises(VideoRequestError, match=hint) as error:
            await provider.create_video(VideoGenerationParams(mode='text_to_video', prompt='云'))
        assert error.value.definitely_rejected and 'private' not in str(error.value)


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
@pytest.mark.parametrize('url', ['http://localhost/frame', 'https://127.0.0.1/frame', 'data:image/png;base64,AA==', None])
async def test_fastaitoken_invalid_upload_never_creates_job(url):
    calls = []

    def upload(request):
        calls.append(request.url.path)
        return httpx.Response(200, json={'url': url})

    connection = dict(model_name=_KLING_TIME, model_base_url=_GATEWAY, api_key='fixture')
    async with build_video_provider(connection, transport=httpx.MockTransport(upload)) as provider:
        with pytest.raises(VideoRequestError, match='上传素材') as error:
            await provider.create_video(VideoGenerationParams(
                mode='image_to_video', prompt='云', first_frame=VideoFrameInput(b'frame', 'image/png')))
        assert error.value.definitely_rejected
    assert calls == ['/api/v1/uploads']


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
async def test_fastaitoken_poll_distinguishes_progress_and_failure():
    replies = iter([
        dict(status='processing', progress=37, error_code='upstream_retry'),
        dict(status='failed', error_code='reference_media_unavailable', error_message='private'),
    ])
    connection = dict(model_name=_KLING_TIME, model_base_url=_GATEWAY, api_key='fixture')
    transport = httpx.MockTransport(lambda request: httpx.Response(200, json=next(replies)))
    async with build_video_provider(connection, transport=transport) as provider:
        active = await provider.poll_video('existing')
        assert active.status == 'running' and active.progress == 37
        failed = await provider.poll_video('existing')
        assert failed.status == 'failed' and '素材' in failed.error and 'private' not in failed.error


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
@pytest.mark.parametrize('mixed', [False, True])
async def test_hseedance_omni_uploads(mixed):
    media = [VideoFrameInput(b'picture', 'image/webp')]
    if mixed:
        media.extend([VideoFrameInput(b'clip', 'video/mp4'), VideoFrameInput(b'voice', 'audio/mpeg'),
                      VideoFrameInput(b'photo', 'image/jpeg'), VideoFrameInput(b'sound', 'audio/wav')])
    urls = []

    def gateway(request):
        if request.url.path == '/api/v1/uploads':
            item = media[len(urls)]
            assert item.data in request.content and item.mime_type.encode() in request.content
            urls.append(f'https://media.example.test/{len(urls)}')
            return httpx.Response(200, json={'url': urls[-1]})
        assert request.url.path == '/v1/videos/generations'
        assert json.loads(request.content) == {
            'model': _HSEEDANCE, 'prompt': '海面', 'duration': 15, 'resolution': '2k', 'mode': 'omni', 'ratio': '21:9',
            'images': [urls[0], urls[3]] if mixed else [urls[0]],
            **({'videos': [urls[1]], 'audio': [urls[2], urls[4]]} if mixed else {}),
        }
        return httpx.Response(202, json={'task_id': 'remote'})

    connection = dict(model_name=_HSEEDANCE, model_base_url=_GATEWAY, api_key='fixture')
    async with build_video_provider(connection, transport=httpx.MockTransport(gateway)) as provider:
        await provider.create_video(VideoGenerationParams(mode='image_to_video', prompt='海面', duration_sec=15,
                                    resolution='2k', aspect_ratio='21:9', omni_media=tuple(media)))


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
async def test_hseedance_omni_upload_rejection_stops_submission():
    calls = []

    def gateway(request):
        calls.append(request.url.path)
        if len(calls) == 1:
            return httpx.Response(200, json={'url': 'https://media.example.test/image'})
        return httpx.Response(503, json={'error': {'message': 'private'}})

    connection = dict(model_name=_HSEEDANCE, model_base_url=_GATEWAY, api_key='fixture')
    async with build_video_provider(connection, transport=httpx.MockTransport(gateway)) as provider:
        with pytest.raises(VideoRequestError, match='上传素材') as error:
            await provider.create_video(VideoGenerationParams(mode='image_to_video', prompt='云', omni_media=(
                VideoFrameInput(b'frame', 'image/png'), VideoFrameInput(b'clip', 'video/mp4'))))
        assert error.value.definitely_rejected and 'private' not in str(error.value)
    assert calls == ['/api/v1/uploads'] * 2


def test_video_options_depend_on_service_and_explicit_fields():
    official = resolve_video_options('sora-2', {}, None, 'https://api.openai.com/v1')
    assert official['durations'] == [4, 8, 12] and official['resolutions'] == ['720p']
    assert resolve_video_options('vendor/wan2.1-i2v', {}, None)['modes'] == ['image_to_video']
    assert resolve_video_options('other', {}, None)['source'] == 'default'
    options = resolve_video_options('MiniMax-H3', {'video': {'sizeFormat': 'size'}}, {'video_options': {'durations': [6]}})
    assert options['durations'] == [6] and options['sizeFormat'] == 'size' and options['resolutions'] == ['768p']
    assert options['source'] == 'manual'
    for invalid in [{'sizeFormat': 'pixels', 'resolutions': ['768p']}, {'modes': []}, {'durations': [True]},
                    {'sizeFormat': 'auto', 'resolutions': ['720p', '1080p']}, {'supportsAudio': 'false'}]:
        with pytest.raises(ValueError):
            validate_video_override(invalid)


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
@pytest.mark.parametrize('fmt', ['auto', 'size', 'resolution'])
async def test_vendor_resolution_never_substitutes_pixels(fmt):
    requests = []

    async def handler(request):
        requests.append((await request.aread()).decode())
        return httpx.Response(200, json={'id': 'job'})

    async with OpenAIVideosProvider(api_key='test', model='MiniMax-H3', base_url='https://video.example.test',
                                    transport=httpx.MockTransport(handler)) as provider:
        await provider.create_video(VideoGenerationParams(mode='text_to_video', prompt='云', resolution='768p', size_format=fmt))
    body, = requests
    assert '1280x720' not in body and '1792x1024' not in body
    assert ('name="size"' in body) == (fmt == 'size')
    assert ('name="resolution"' in body) == (fmt == 'resolution')
    assert ('768P' in body) == (fmt != 'auto')


_FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"


@pytest.mark.parametrize("model,configured,base_url,expected", [
    ("sora-2", "auto", "https://api.openai.com/v1", "openai_videos"),
    ("kling-v2", "auto", "https://relay.example.test/v1", "openai_videos"),
    ("veo-3.0-generate-001", "auto", "", "gemini_veo"),
    ("veo-3.0-generate-001", "auto", "https://generativelanguage.googleapis.com/v1beta", "gemini_veo"),
    ("veo-3.0-generate-001", "gemini", "https://proxy.example.test", "gemini_veo"),
    ("sora-2", "anthropic", "https://api.anthropic.com", None),
    ("sora-2", "ollama", "http://127.0.0.1:11434", None),
    ("sora-2", "images", "https://api.openai.com/v1", None),
])
def test_video_wire_protocol_selection(model, configured, base_url, expected):
    assert video_wire_protocol(model, configured, base_url) == expected
    assert is_video_generation_model(model, configured, base_url) is (expected is not None)


@pytest.mark.anyio
@pytest.mark.parametrize("anyio_backend", ["asyncio"])
async def test_openai_videos_lifecycle_with_cross_origin_download_isolation():
    seen: list[tuple[str, str, dict[str, str], bytes]] = []
    poll_count = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal poll_count
        seen.append((request.method, str(request.url), dict(request.headers), request.content))
        if request.method == "POST" and str(request.url) == "https://video.example.test/v1/videos":
            body_text = request.content.decode("latin1")
            assert 'name="model"' in body_text and "sora-2" in body_text
            assert 'name="seconds"' in body_text and "8" in body_text
            assert 'name="size"' in body_text and "1792x1024" in body_text
            assert 'name="input_reference"' in body_text
            assert "Avoid: watermark" in body_text
            return httpx.Response(200, json={"id": "vid_job_1", "status": "queued"})
        if request.method == "GET" and str(request.url) == "https://video.example.test/v1/videos/vid_job_1":
            poll_count += 1
            if poll_count == 1:
                return httpx.Response(200, json={"id": "vid_job_1", "status": "in_progress", "progress": 45})
            return httpx.Response(
                200,
                json={"id": "vid_job_1", "status": "completed", "url": "https://cdn.other.test/clips/out.mp4"},
            )
        if request.method == "GET" and str(request.url) == "https://cdn.other.test/clips/out.mp4":
            assert "authorization" not in {k.lower() for k in request.headers}
            return httpx.Response(200, content=_FAKE_MP4, headers={"Content-Type": "video/mp4"})
        if request.method == "DELETE" and str(request.url) == "https://video.example.test/v1/videos/vid_job_1":
            return httpx.Response(204)
        return httpx.Response(404)

    transport = httpx.MockTransport(handler)
    async with OpenAIVideosProvider(
        api_key="sk-secret-video",
        model="sora-2",
        base_url="https://video.example.test",
        transport=transport,
    ) as provider:
        created = await provider.create_video(
            VideoGenerationParams(
                mode="image_to_video",
                prompt="海边日落慢推镜头",
                negative_prompt="watermark",
                aspect_ratio="16:9",
                duration_sec=8,
                resolution="1080p",
                first_frame=VideoFrameInput(data=b"\x89PNG\r\n\x1a\n", mime_type="image/png"),
            )
        )
        assert created.job_id == "vid_job_1"
        assert created.status == "queued"

        step1 = await provider.poll_video("vid_job_1")
        assert step1.status == "running" and step1.progress == 45

        step2 = await provider.poll_video("vid_job_1")
        assert step2.status == "done" and step2.download_url == "https://cdn.other.test/clips/out.mp4"

        content, mime = await provider.download_video("vid_job_1", step2.download_url)
        assert content == _FAKE_MP4 and mime == "video/mp4"

        await provider.cancel_video("vid_job_1")
    assert any(method == "DELETE" for method, _, _, _ in seen)


@pytest.mark.anyio
@pytest.mark.parametrize("anyio_backend", ["asyncio"])
async def test_openai_videos_same_origin_content_fallback_and_redirect_strips_auth():
    captured_auth: list[tuple[str, bool]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        has_auth = "authorization" in {k.lower() for k in request.headers}
        captured_auth.append((str(request.url), has_auth))
        if str(request.url) == "https://video.example.test/v1/videos/vid_2/content":
            return httpx.Response(302, headers={"Location": "https://storage.cdn.example/v.mp4"})
        if str(request.url) == "https://storage.cdn.example/v.mp4":
            return httpx.Response(200, content=_FAKE_MP4, headers={"Content-Type": "video/mp4"})
        return httpx.Response(404)

    async with OpenAIVideosProvider(
        api_key="sk-secret-video",
        model="sora-2",
        base_url="https://video.example.test/v1",
        transport=httpx.MockTransport(handler),
    ) as provider:
        data, mime = await provider.download_video("vid_2")
        assert data == _FAKE_MP4 and mime == "video/mp4"

    assert captured_auth == [
        ("https://video.example.test/v1/videos/vid_2/content", True),
        ("https://storage.cdn.example/v.mp4", False),
    ]


@pytest.mark.anyio
@pytest.mark.parametrize("anyio_backend", ["asyncio"])
async def test_openai_videos_separates_definite_rejection_from_uncertain_5xx():
    def reject_400(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, json={"error": {"message": "invalid prompt sk-leak-test"}})

    def fail_503(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, json={"error": {"message": "upstream busy"}})

    async with OpenAIVideosProvider(
        api_key="sk-leak-test",
        model="sora-2",
        base_url="https://video.example.test/v1",
        transport=httpx.MockTransport(reject_400),
    ) as p400:
        with pytest.raises(VideoRequestError) as exc_info:
            await p400.create_video(VideoGenerationParams(mode="text_to_video", prompt="hello"))
        assert exc_info.value.definitely_rejected is True
        assert "sk-leak-test" not in str(exc_info.value)

    async with OpenAIVideosProvider(
        api_key="sk-leak-test",
        model="sora-2",
        base_url="https://video.example.test/v1",
        transport=httpx.MockTransport(fail_503),
    ) as p503:
        with pytest.raises(VideoRequestError) as exc_info:
            await p503.create_video(VideoGenerationParams(mode="text_to_video", prompt="hello"))
        assert exc_info.value.definitely_rejected is False


@pytest.mark.anyio
@pytest.mark.parametrize("anyio_backend", ["asyncio"])
async def test_gemini_veo_lifecycle_frames_base64_and_uri():
    calls: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, str(request.url)))
        assert request.headers.get("x-goog-api-key") == "gm-secret-key"
        if request.method == "POST" and str(request.url).endswith("/models/veo-3.0-generate-001:predictLongRunning"):
            body = json.loads(request.content)
            instance = body["instances"][0]
            assert instance["prompt"] == "森林清晨"
            assert instance["image"]["mimeType"] == "image/png"
            assert instance["lastFrame"]["mimeType"] == "image/jpeg"
            assert body["parameters"] == {
                "aspectRatio": "9:16",
                "durationSeconds": 8,
                "resolution": "1080p",
                "negativePrompt": "blur",
                "generateAudio": True,
                "seed": 42,
            }
            return httpx.Response(200, json={"name": "models/veo-3.0-generate-001/operations/op-9"})
        if request.method == "GET" and str(request.url).endswith("/models/veo-3.0-generate-001/operations/op-9"):
            if sum(1 for m, _ in calls if m == "GET") == 1:
                return httpx.Response(200, json={"done": False, "metadata": {"progressPercent": 60}})
            return httpx.Response(
                200,
                json={
                    "done": True,
                    "response": {
                        "generateVideoResponse": {
                            "generatedSamples": [
                                {
                                    "video": {
                                        "bytesBase64Encoded": base64.b64encode(_FAKE_MP4).decode(),
                                        "mimeType": "video/mp4",
                                    }
                                }
                            ]
                        }
                    },
                },
            )
        if request.method == "POST" and str(request.url).endswith(":cancel"):
            return httpx.Response(200, json={})
        return httpx.Response(404)

    connection = {
        "model_name": "veo-3.0-generate-001",
        "model_protocol": "auto",
        "model_base_url": "",
        "api_key": "gm-secret-key",
    }
    provider = build_video_provider(connection, transport=httpx.MockTransport(handler))
    assert isinstance(provider, GeminiVeoProvider)
    async with provider:
        created = await provider.create_video(
            VideoGenerationParams(
                mode="image_to_video",
                prompt="森林清晨",
                negative_prompt="blur",
                aspect_ratio="9:16",
                duration_sec=8,
                resolution="1080p",
                with_audio=True,
                seed="42",
                first_frame=VideoFrameInput(data=b"pngbytes", mime_type="image/png"),
                last_frame=VideoFrameInput(data=b"jpgbytes", mime_type="image/jpeg"),
            )
        )
        assert created.job_id == "models/veo-3.0-generate-001/operations/op-9"

        poll1 = await provider.poll_video(created.job_id)
        assert created.progress == 0
        assert poll1.status == "running" and poll1.progress == 60

        poll2 = await provider.poll_video(created.job_id)
        assert poll2.status == "done" and poll2.inline_bytes == _FAKE_MP4 and poll2.mime_type == "video/mp4"

        await provider.cancel_video(created.job_id)
    assert any(url.endswith(":cancel") for _, url in calls)


_RUNWAY = 'https://api.dev.runwayml.com/v1'
_KLING = 'https://api-singapore.klingai.com'
_LUMA = 'https://api.lumalabs.ai/dream-machine/v1'
_CDN = 'https://cdn.example.test/out.mp4'


@pytest.mark.parametrize('base,model,protocol,modes', [
    (_RUNWAY, 'gen4.5', 'runway', ['text_to_video', 'image_to_video']),
    (_RUNWAY, 'gen4_turbo', 'runway', ['image_to_video']),
    (_RUNWAY, 'klingO3_pro', 'runway', ['image_to_video']),
    (_KLING, 'kling-v2-6', 'kling', ['text_to_video', 'image_to_video']),
    (_LUMA, 'ray-2', 'luma', ['text_to_video']),
    (_LUMA, 'ray-flash-2', 'luma', ['text_to_video']),
])
def test_native_video_options(base, model, protocol, modes):
    assert video_wire_protocol(model, 'auto', base) == protocol
    assert video_wire_protocol('unsupported', 'auto', base) is None
    assert video_wire_protocol(model, 'auto', base + '/other') is None
    assert video_wire_protocol(model, 'auto', 'https://relay.example.test/v1') == 'openai_videos'
    assert supported_purposes({'model_name': model}, {'effective_base_url': base}) == ['video']
    options = resolve_video_options(model, {}, None, base)
    assert options['fixedParameters'] is True
    assert options['modes'] == modes and options['source'] == 'builtin'
    assert bool(options.get('supportsReferenceVideo')) == (model == 'klingO3_pro')


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
@pytest.mark.parametrize('base,model,mode,route,poll', [
    (_RUNWAY, 'klingO3_pro', 'image_to_video', 'video_to_video', 'tasks/task1'),
    (_RUNWAY, 'gen4.5', 'text_to_video', 'text_to_video', 'tasks/task1'),
    (_RUNWAY, 'gen4_turbo', 'image_to_video', 'image_to_video', 'tasks/task1'),
    (_KLING, 'kling-v2-6', 'image_to_video', 'image-to-video/kling-2.6', 'tasks?task_ids=task1'),
    (_KLING, 'kling-v2-6', 'text_to_video', 'text-to-video/kling-2.6', 'tasks?task_ids=task1'),
    (_LUMA, 'ray-2', 'text_to_video', 'generations/video', 'generations/task1'),
])
async def test_native_video_lifecycle(base, model, mode, route, poll):
    connection = {'model_name': model, 'model_base_url': base, 'api_key': 'test'}
    video_edit = model == 'klingO3_pro'
    frame = VideoFrameInput(b'first', 'image/png') if mode == 'image_to_video' and not video_edit else None
    params = VideoGenerationParams(mode=mode, prompt='sea', first_frame=frame, resolution='1080p' if video_edit else '720p',
                                   last_frame=frame if base == _KLING else None, reference_video=_FAKE_MP4 if video_edit else None)
    complete = iter([False, True])
    deletes = []

    def handle(request):
        url = str(request.url)
        if url == _CDN:
            assert 'authorization' not in request.headers
            if request.method == 'POST':
                assert b'signed' in request.content and (_FAKE_MP4 if video_edit else b'first') in request.content
                return httpx.Response(204)
            return httpx.Response(200, content=_FAKE_MP4)
        assert request.headers['authorization'] == 'Bearer test'
        if base == _RUNWAY:
            assert request.headers['x-runway-version'] == '2024-11-06'
        if url == f'{_RUNWAY}/uploads':
            assert json.loads(request.content)['type'] == 'ephemeral'
            return httpx.Response(200, json={'uploadUrl': _CDN, 'runwayUri': 'runway://file', 'fields': {'key': 'signed'}})
        if request.method == 'POST':
            assert url == f'{base}/{route}'
            body = json.loads(request.content)
            if video_edit:
                assert body == {'model': model, 'promptText': 'sea', 'promptVideo': 'runway://file'}
            if base == _RUNWAY and not video_edit:
                assert body['ratio'] == '1280:720' and body['duration'] == 5
                if frame:
                    assert body['promptImage'] == 'runway://file'
            if base == _KLING:
                assert body['settings']['resolution'] == '720p'
                if frame:
                    assert body['contents'][1:] == [{'type': kind, 'url': 'Zmlyc3Q='} for kind in ('first_frame', 'last_frame')]
                    assert 'aspect_ratio' not in body['settings']
                if not frame:
                    assert body['settings']['aspect_ratio'] == '16:9'
                return httpx.Response(200, json={'code': 0, 'data': {'id': 'task1'}})
            if base == _LUMA:
                assert body['duration'] == '5s' and body['model'] == model
            return httpx.Response(200, json={'id': 'task1'})
        assert url == f'{base}/{poll}'
        if request.method == 'DELETE':
            deletes.append(url)
            return httpx.Response(204)
        done = next(complete)
        if base == _RUNWAY:
            return httpx.Response(200, json={'status': 'SUCCEEDED' if done else 'RUNNING', 'output': [_CDN]})
        if base == _KLING:
            return httpx.Response(200, json={'data': [{'id': 'task1', 'status': 'succeeded' if done else 'processing',
                                                       'outputs': [{'type': 'video', 'url': _CDN}]}]})
        return httpx.Response(200, json={'state': 'completed' if done else 'dreaming', 'assets': {'video': _CDN}})

    async with build_video_provider(connection, transport=httpx.MockTransport(handle)) as provider:
        created = await provider.create_video(params)
        assert created.job_id == 'task1'
        assert (await provider.poll_video(created.job_id)).status == 'running'
        result = await provider.poll_video(created.job_id)
        assert result.status == 'done' and result.download_url == _CDN
        assert await provider.download_video(created.job_id, result.download_url) == (_FAKE_MP4, 'video/mp4')
        await provider.cancel_video(created.job_id)
        assert bool(deletes) == (base == _RUNWAY)


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
@pytest.mark.parametrize('status,frame,rejected', [(400, False, True), (503, False, False), (503, True, True),
                                                  (200, False, False), (200, True, True)])
async def test_native_video_submission_billing_boundary(status, frame, rejected):
    paths = []

    def handle(request):
        paths.append(request.url.path)
        return httpx.Response(status, json={'uploadUrl': 'http://127.0.0.1/private'})

    connection = {'model_name': 'gen4.5', 'model_base_url': _RUNWAY, 'api_key': 'test'}
    params = VideoGenerationParams(mode='image_to_video' if frame else 'text_to_video', prompt='sea',
                                   first_frame=VideoFrameInput(b'pic', 'image/png') if frame else None)
    async with build_video_provider(connection, transport=httpx.MockTransport(handle)) as provider:
        with pytest.raises(VideoRequestError) as exc:
            await provider.create_video(params)
    assert exc.value.definitely_rejected is rejected
    assert paths == ['/v1/uploads' if frame else '/v1/text_to_video']
