"""Exercise Agent image submission with real storage and deterministic Images API responses."""
import asyncio
import base64
import json
from email import policy
from email.parser import BytesParser
from io import BytesIO
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from PIL import Image

from app.attachments import service as files
from app.chat import chat_image_edit, studio_generate as studio
from app.chat.conversations import create_conversation
from app.chat.image_assets import asset_file, asset_metadata
from app.chat.studio_library import history_item
from app.db import connect
from app.workspace import resolve_db_path
from test_studio_generate import png, wire, workspace


async def wait_task():
    worker = studio._active[resolve_db_path()][2]
    await asyncio.wait_for(asyncio.shield(worker), timeout=20)


@pytest.fixture
def image_source(workspace, tmp_path, monkeypatch):
    cid = create_conversation('智能体图片')['id']
    data = base64.b64decode(png((8, 8)))
    store = files.AttachmentStore(local_root=tmp_path / 'objects')
    monkeypatch.setattr(files, 'get_attachment_store', lambda: store)
    settings = SimpleNamespace(attachment_vision_enabled=True)
    monkeypatch.setattr(files, 'get_settings', lambda: settings)
    monkeypatch.setattr(chat_image_edit, 'get_settings', lambda: settings)
    attachment = files.create_attachment(cid, 'image', 'reference.png', data, store=store)
    files.parse_attachment(attachment['id'], store=store)
    return cid, {'kind': 'attachment', 'id': attachment['id'], 'sha256': attachment['sha256']}, data


def multipart(request):
    data = BytesParser(policy=policy.default).parsebytes(
        b'Content-Type: ' + request.headers['content-type'].encode() + b'\r\n\r\n' + request.content
    )
    return {field.get_param('name', header='content-disposition'): field.get_payload(decode=True)
            for field in data.iter_parts()}


@pytest.mark.parametrize(('mode', 'use_reference'), [('generate', False), ('generate', True), ('edit', True)])
def test_agent_wire_and_persisted_result(image_source, monkeypatch, mode, use_reference):
    cid, source, original = image_source
    if use_reference:
        files.prepare_attachment_vision_url(source['id'])
    calls = []
    prompt = '  按第一段说明处理画面。\n\n保留第二段。  '
    size = '1536x1024' if mode == 'generate' and use_reference else 'auto'
    result = png((16, 16))

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={'data': [{'b64_json': result}]})

    wire(monkeypatch, handler)

    async def run():
        request = studio.GenerateIn(request_id=uuid4(), prompt=prompt, size=size)
        kwargs = dict(conversation_id=cid, agent_mode=mode, agent_source=source if use_reference else None)
        task_id = await studio.submit(request, **kwargs)
        assert history_item(task_id)['status'] == 'running'
        assert await studio.submit(request, **kwargs) == task_id == str(request.request_id)
        await wait_task()
        item = history_item(task_id)
        assert item['prompt'] == prompt and item['conversation_id'] == cid and item['status'] == 'done'
        assert len(item['assets']) == 1
        aid = item['assets'][0]['id']
        assert asset_metadata(aid)['message_id'] is None
        assert asset_file(aid)[0].read_bytes() == base64.b64decode(result)
        with connect() as conn:
            operation = conn.execute('SELECT status,result_json FROM chat_image_operations WHERE id=?', (task_id,)).fetchone()
            assert operation['status'] == 'done'
            assert json.loads(operation['result_json'])['image_generation_prompt'] == prompt
            assert conn.execute('SELECT count(*) FROM chat_messages WHERE conversation_id=?', (cid,)).fetchone()[0] == 0
        if use_reference:
            # 重放仅检查任务身份，即使原图已撤回授权也返回已保存的回执。
            with connect() as conn:
                conn.execute("UPDATE attachments SET vision_status='not_requested' WHERE id=?", (source['id'],))
        assert await studio.submit(request, **kwargs) == task_id

    asyncio.run(run())
    assert len(calls) == 1
    if not use_reference:
        assert calls[0].url.path == '/v1/images/generations'
        assert json.loads(calls[0].content) == {'model': 'gpt-image-1.5', 'prompt': prompt, 'n': 1}
        return
    assert calls[0].url.path == '/v1/images/edits'
    fields = multipart(calls[0])
    assert fields['n'] == b'1' and fields['model'] == b'gpt-image-1.5'
    with Image.open(BytesIO(fields['image'])) as sent, Image.open(BytesIO(original)) as uploaded:
        assert sent.format == 'PNG' and sent.convert('RGB').tobytes() == uploaded.tobytes()
    if mode == 'edit':
        assert fields['prompt'].decode() == prompt and 'size' not in fields
        return
    assert fields['prompt'].decode().endswith(prompt)
    assert 'Create a new composition' in fields['prompt'].decode()
    assert fields['size'] == size.encode()


def test_agent_idempotency_binds_conversation_mode_and_source(image_source, monkeypatch):
    cid, source, _ = image_source
    files.prepare_attachment_vision_url(source['id'])
    other_cid = create_conversation('另一个对话')['id']
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={'data': [{'b64_json': png((8, 8))}]})

    wire(monkeypatch, handler)

    async def run():
        request = studio.GenerateIn(request_id=uuid4(), prompt='生成新图')
        kwargs = dict(conversation_id=cid, agent_mode='generate', agent_source=source)
        task_id = await studio.submit(request, **kwargs)
        for override in [dict(conversation_id=other_cid), dict(agent_mode='edit'), dict(agent_source=None),
                         *(dict(agent_source={**source, key: value}) for key, value in
                           [('id', 'other-image'), ('sha256', '0' * 64), ('kind', 'generated')])]:
            with pytest.raises(studio.StudioConflict):
                await studio.submit(request, **{**kwargs, **override})
        await wait_task()
        assert await studio.submit(request, **kwargs) == task_id

    asyncio.run(run())
    assert len(calls) == 1


def test_agent_rejects_unapproved_sources_and_unsupported_reference_models(image_source, workspace, monkeypatch):
    cid, source, _ = image_source
    other_cid = create_conversation('另一个对话')['id']
    wire(monkeypatch, lambda _: pytest.fail('invalid submission must not reach the provider'))

    async def run():
        request = studio.GenerateIn(request_id=uuid4(), prompt='生成新图')
        for kwargs, error in [
            (dict(agent_mode='generate'), '指定所属对话'),
            (dict(agent_mode='edit', conversation_id=cid), '需要一张原图'),
            (dict(agent_mode='generate', conversation_id=cid, agent_source=[source]), 'valid dictionary'),
            (dict(agent_mode='generate', conversation_id=cid, agent_source=source), '未授权'),
        ]:
            with pytest.raises(ValueError, match=error):
                await studio.submit(request, **kwargs)
        files.prepare_attachment_vision_url(source['id'])
        with pytest.raises(ValueError, match='未授权'):
            await studio.submit(request, conversation_id=other_cid, agent_mode='generate', agent_source=source)
        with pytest.raises(ValueError, match='原图内容已发生变化'):
            await studio.submit(request, conversation_id=cid, agent_mode='generate',
                                agent_source={**source, 'sha256': '0' * 64})
        for model in ('private-image-v9', 'grok-4.7'):
            unsupported = studio.GenerateIn(request_id=uuid4(), prompt='生成新图', profile_id=workspace[model])
            with pytest.raises(ValueError, match='不支持参考图生图'):
                await studio.submit(unsupported, conversation_id=cid, agent_mode='generate', agent_source=source)

    asyncio.run(run())
    with connect() as conn:
        assert conn.execute('SELECT count(*) FROM image_studio_tasks').fetchone()[0] == 0


def test_agent_generated_reference_uses_prior_reply_and_respects_model_boundary(workspace, monkeypatch):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={'data': [{'b64_json': png((8, 8))}]})

    wire(monkeypatch, handler)

    async def run():
        prior_id = await studio.submit(studio.GenerateIn(request_id=uuid4(), prompt='生成一张蓝图'))
        await wait_task()
        prior = history_item(prior_id)
        asset = prior['assets'][0]
        cid = prior['conversation_id']
        source = {'kind': 'generated', 'id': asset['id'], 'sha256': asset['sha256']}
        kwargs = dict(conversation_id=cid, agent_mode='generate', agent_source=source)
        crossing = studio.GenerateIn(request_id=uuid4(), prompt='生成新图', profile_id=workspace['gpt-image-2'])
        with pytest.raises(ValueError, match='确认目标模型服务'):
            await studio.submit(crossing, **kwargs)
        tid = await studio.submit(studio.GenerateIn(request_id=uuid4(), prompt='生成新图'), **kwargs)
        await wait_task()
        item = history_item(tid)
        assert item['status'] == 'done' and item['source_asset_id'] is None
        with pytest.raises(ValueError, match='原图不属于当前对话'):
            await studio.submit(studio.GenerateIn(request_id=uuid4(), prompt='再生成新图'),
                                **{**kwargs, 'agent_source': {'kind': 'generated', 'id': item['assets'][0]['id'],
                                                             'sha256': item['assets'][0]['sha256']}})
        with connect() as conn:
            assert conn.execute('SELECT count(*) FROM chat_messages WHERE conversation_id=?', (cid,)).fetchone()[0] == 2

    asyncio.run(run())
    assert [call.url.path for call in calls] == ['/v1/images/generations', '/v1/images/edits']


@pytest.mark.parametrize(('status_code', 'expected'), [(400, 'failed'), (500, 'uncertain')])
def test_agent_failed_or_uncertain_task_is_not_retried(image_source, monkeypatch, status_code, expected):
    cid, source, _ = image_source
    files.prepare_attachment_vision_url(source['id'])
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(status_code, json={'error': {'message': 'upstream details'}})

    wire(monkeypatch, handler)

    async def run():
        request = studio.GenerateIn(request_id=uuid4(), prompt='生成新图')
        kwargs = dict(conversation_id=cid, agent_mode='generate', agent_source=source)
        task_id = await studio.submit(request, **kwargs)
        await wait_task()
        item = history_item(task_id)
        assert item['status'] == expected and not item['assets']
        assert 'upstream details' not in item['error']
        assert await studio.submit(request, **kwargs) == task_id
        with connect() as conn:
            assert conn.execute('SELECT count(*) FROM chat_messages WHERE conversation_id=?', (cid,)).fetchone()[0] == 0

    asyncio.run(run())
    assert len(calls) == 1
