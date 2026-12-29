import json

import httpx
import pytest

from app.models.video_options import resolve_video_options
from app.models.video_providers import VideoFrameInput, VideoGenerationParams, build_video_provider

RUNWAY = 'https://api.dev.runwayml.com/v1'
WAN = 'https://workspace.ap-southeast-1.maas.aliyuncs.com/api/v1'
H3 = 'https://api.minimax.io/v2'


@pytest.mark.parametrize('model, host', [
    ('sora-2-pro', 'api.openai.com'),
    ('veo-3.1-fast-generate-preview', 'generativelanguage.googleapis.com'),
])
def test_retired_models_only_block_official_endpoints(model, host):
    assert '停用' in resolve_video_options(model, {}, None, f'https://{host}')['unavailableReason']
    assert 'unavailableReason' not in resolve_video_options(model, {}, None, f'https://{host}.example.org')


def test_mode_specific_dimensions_and_region():
    turbo = resolve_video_options('gen4_turbo', {}, None, RUNWAY)
    assert turbo['durations'] == list(range(2, 11))
    assert '21:9' in turbo['aspectRatios'] and '9:21' not in turbo['aspectRatios']
    gen = resolve_video_options('gen4.5', {}, None, RUNWAY)
    assert '9:21' in gen['imageAspectRatios'] and '9:21' not in gen['aspectRatios']
    assert resolve_video_options('wan2.6-t2v', {}, None, WAN)['durations'] == list(range(2, 16))
    virginia = WAN.replace('ap-southeast-1', 'us-east-1')
    assert resolve_video_options('wan2.6-t2v', {}, None, virginia)['durations'] == [5, 10, 15]
    assert resolve_video_options('wan2.2-t2v-plus', {}, None, WAN)['resolutions'] == ['480p', '1080p']
    assert resolve_video_options('wan2.5-t2v-preview', {}, None, WAN)['durations'] == [5, 10]
    assert resolve_video_options('MiniMax-H3', {}, None, H3)['durations'] == list(range(4, 16))
    assert resolve_video_options('MiniMax-H3', {}, None, 'https://cf.api.fan/v1')['resolutions'] == ['768p']


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
@pytest.mark.parametrize('model, base', [('MiniMax-H3', H3), ('wan2.6-t2v', WAN), ('wan2.7-t2v', WAN)])
async def test_native_generation_and_polling(model, base):
    def respond(request):
        if request.method == 'POST':
            body = json.loads(request.content)
            if base == H3:
                assert request.url.path == '/v2/video_generation'
                assert body['resolution'] == '2K' and body['duration'] == 15 and body['generate_audio']
                assert body['ratio'] == 'adaptive'
                assert [item['role'] for item in body['content'][1:]] == ['first_frame', 'last_frame']
                assert body['content'][1]['image_url']['url'].startswith('data:image/png;base64,')
                return httpx.Response(200, json={'task_id': 'abc'})
            assert request.headers['X-DashScope-Async'] == 'enable'
            assert request.url.path.endswith('/video-generation/video-synthesis')
            assert body['parameters'] == ({'duration': 15, 'ratio': '16:9', 'resolution': '720P'}
                                          if model == 'wan2.7-t2v' else {'duration': 15, 'size': '1280*720'})
            return httpx.Response(200, json={'output': {'task_id': 'abc'}})
        if base == H3:
            assert request.url.path == '/v2/query/video_generation/abc'
            return httpx.Response(200, json={'task': {'status': 'succeeded', 'content': {'url': 'https://cdn.test/out'}}})
        assert request.url.path == '/api/v1/tasks/abc'
        return httpx.Response(200, json={'output': {'task_status': 'SUCCEEDED', 'video_url': 'https://cdn.test/out'}})

    frame = VideoFrameInput(b'frame', 'image/png') if base == H3 else None
    connection = {'model_name': model, 'model_base_url': base, 'api_key': 'test'}
    async with build_video_provider(connection, transport=httpx.MockTransport(respond)) as provider:
        task = await provider.create_video(VideoGenerationParams(
            mode='image_to_video' if frame else 'text_to_video', prompt='sea', duration_sec=15,
            resolution='2k' if frame else '720p', with_audio=bool(frame), first_frame=frame, last_frame=frame))
        assert (await provider.poll_video(task.job_id)).download_url == 'https://cdn.test/out'
