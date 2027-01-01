from __future__ import annotations

import base64
import json
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from PIL import Image

from api_client import create_authenticated_client, register_authenticated_client
from app import db
from app.chat.conversations import create_conversation
from app.chat.image_assets import begin_generation, persist_images
from app.db import DB_SCHEMA_VERSION, connect, init_db
from app.domain import ModelResponse
from app.domain.agent import ModelImageOutput
from app.workspace import resolve_db_path, use_workspace


def _image(operation_id: str, conversation_id: int, *, studio: bool = True, dimensions=(48, 32)):
    buf = BytesIO()
    Image.new('RGB', dimensions, '#aabbcc').save(buf, 'PNG')
    pixels = buf.getvalue()
    if studio:
        with connect() as conn:
            conn.execute("""INSERT INTO image_studio_tasks
                    (id,request_hash,conversation_id,prompt,size,model_name,status)
                    VALUES (?, 'fake-hash',?,'First studio 猫','1536x1024','test','done')""", (operation_id, conversation_id))
    begin_generation(operation_id, conversation_id, {'model_name': 'test'})
    response = ModelResponse(images=[ModelImageOutput(item_id='output', base64_data=base64.b64encode(pixels).decode())])
    return persist_images(operation_id, response, 'test')['assets'][0], pixels


@pytest.fixture
def clients(tmp_path, monkeypatch):
    from app.main import app
    monkeypatch.setattr(db, 'DB_PATH', tmp_path/'api.db')
    init_db()
    owner = create_authenticated_client(app)
    other = register_authenticated_client(app, 'other-studio@example.com')
    try:
        yield owner, other
    finally:
        owner.close()
        other.close()


@pytest.mark.anyio
@pytest.mark.parametrize('anyio_backend', ['asyncio'])
async def test_completion_waits_for_generation_without_cancelling_it(clients, monkeypatch):
    import asyncio

    from fastapi import Response
    from app.api.studio_library import studio_task_completion
    from app.chat import studio_generate as studio

    task_id = str(uuid4())
    release = asyncio.Event()
    with use_workspace(1):
        cid = create_conversation('完成通知')['id']
        with connect() as conn:
            conn.execute("""INSERT INTO image_studio_tasks
                    (id,request_hash,conversation_id,prompt,size,model_name,status)
                    VALUES (?, 'chat-v1:test', ?, '猫', 'auto', 'test', 'running')""", (task_id, cid))

        async def generate():
            await release.wait()
            _image(task_id, cid, studio=False)
            studio._publish(task_id, cid, {}, 'test', agent_task=True)

        assert (await studio_task_completion(task_id, Response())).status_code == 204
        waiter_entered = asyncio.Event()
        original_wait = studio.wait_for_generation

        async def wait_for_generation(task_id):
            waiter_entered.set()
            return await original_wait(task_id)

        monkeypatch.setattr(studio, 'wait_for_generation', wait_for_generation)
        worker = asyncio.create_task(generate())
        monkeypatch.setitem(studio._active, resolve_db_path(), (task_id, cid, worker))
        disconnected = asyncio.create_task(studio_task_completion(task_id, Response()))
        await asyncio.wait_for(waiter_entered.wait(), timeout=5)
        waiter_entered.clear()
        waiting = asyncio.create_task(studio_task_completion(task_id, Response()))
        try:
            await asyncio.wait_for(waiter_entered.wait(), timeout=5)
            assert not waiting.done()
            disconnected.cancel()
            with pytest.raises(asyncio.CancelledError):
                await disconnected
            assert not worker.done()
            release.set()
            assert (await asyncio.wait_for(waiting, timeout=1))['status'] == 'done'
        finally:
            release.set()
            await worker


def test_chat_image_generates_directly_and_stays_server_owned(clients, monkeypatch):
    from contextlib import asynccontextmanager

    import app.chat.execution as execution
    from app.domain import AgentRunResult, AgentStreamEvent
    from app.chat import studio_generate as studio
    from app.chat.image_assets import IMAGE_REPEAT_PREFIX, IMAGE_REPEAT_SUFFIX
    from app.chat.image_followup import resolve_image_followup
    from app.agent.model_catalog import create_model_connection
    from app.secret_store import SecretStoreUnavailable

    owner, _ = clients
    text_calls = []
    provider_calls = []
    with use_workspace(1):
        cid = create_conversation('聊天建议')['id']

    class TextRuntime:
        async def run_stream(self, text, **kwargs):
            text_calls.append(text)
            yield AgentStreamEvent(type='completed', result=AgentRunResult(
                content='保留这句文案', provider='test', platform='test', rounds=1,
            ))

    class Adapter:
        name = 'test'

        def size_for_wire(self, action, size):
            return None

        @asynccontextmanager
        async def open(self, connection):
            yield self

        async def generate(self, request):
            provider_calls.append(request)
            buf = BytesIO()
            Image.new('RGB', (4, 4)).save(buf, 'PNG')
            return ModelResponse(images=[ModelImageOutput(item_id='output', base64_data=base64.b64encode(buf.getvalue()).decode())])

    monkeypatch.setattr(execution, 'get_agent_runtime', lambda *a, **k: TextRuntime())
    monkeypatch.setattr(studio, 'connection_image_adapter', lambda _: Adapter())
    monkeypatch.setattr(studio, 'image_design_prompt', lambda *_: pytest.fail('confirmed prompt must not be expanded'))

    turn = '写一句文案，再生成一张猫咪海报'

    def event_input(run_id):
        return {'threadId': str(cid), 'runId': run_id, 'state': {},
                'messages': [{'id': f'in-{run_id}', 'role': 'user', 'content': turn}],
                'tools': [], 'context': [], 'forwardedProps': {}}

    def latest_proposal():
        with use_workspace(1), connect() as conn:
            row = conn.execute('SELECT * FROM chat_image_proposals '
                               'ORDER BY user_message_id DESC LIMIT 1').fetchone()
        return row['assistant_message_id'], row['request_id']

    def assistant_row(message_id):
        with use_workspace(1), connect() as conn:
            return conn.execute('SELECT content,payload_json FROM chat_messages WHERE id=?',
                                (message_id,)).fetchone()

    async def wait_for_status(task_id):
        import asyncio
        with use_workspace(1):
            for _ in range(100):
                with connect() as conn:
                    row = conn.execute('SELECT status FROM image_studio_tasks WHERE id=?', (task_id,)).fetchone()
                if row is not None and row[0] != 'running':
                    return row[0]
                await asyncio.sleep(0.01)
        pytest.fail('图片任务没有结束')

    # 图片请求在回复落库后自动提交；模型与画幅参数只保留在图片工作台。
    assert owner.post('/ag-ui', json=event_input('first-run')).status_code == 200
    aid, rid = latest_proposal()
    row = assistant_row(aid)
    assert row['content'].startswith('保留这句文案') and '图片未生成：' in row['content']
    assert 'image_proposal' not in json.loads(row['payload_json'])
    assert text_calls == ['写一句文案'] and not provider_calls
    with use_workspace(1), connect() as conn:
        assert conn.execute('SELECT status FROM image_studio_tasks WHERE id=?', (rid,)).fetchone()[0] == 'failed'
        assert conn.execute('SELECT COUNT(*) FROM chat_image_operations').fetchone()[0] == 0
    with use_workspace(1):
        assert resolve_image_followup('再生成一张', cid) == f'{IMAGE_REPEAT_PREFIX}生成一张猫咪海报{IMAGE_REPEAT_SUFFIX}'

    with use_workspace(1):
        create_model_connection({'name': 'Image model', 'api_key': 'offline-test-key',
                                 'model_base_url': 'https://studio.example.test/v1',
                                 'model_protocol': 'images', 'model_name': 'gpt-image-2'})

    def missing_credentials(*args, **kwargs):
        raise SecretStoreUnavailable('private credential diagnostic')

    with monkeypatch.context() as patch:
        patch.setattr(studio, 'resolve_purpose_connection', missing_credentials)
        assert owner.post('/ag-ui', json=event_input('credential-run')).status_code == 200
    aid, _ = latest_proposal()
    row = assistant_row(aid)
    assert '模型凭证不可用' in row['content'] and '图片未生成：' in row['content']
    assert 'private credential diagnostic' not in row['content']
    assert 'image_proposal' not in json.loads(row['payload_json'])

    # The busy rejection is only issued before admitting this request. Hold
    # the real workspace reservation with a different image operation.
    with use_workspace(1):
        assert studio.try_reserve_edit('other-image-operation', cid)
        with connect() as conn:
            conversations_before = conn.execute('SELECT COUNT(*) FROM conversations').fetchone()[0]
    try:
        assert owner.post('/ag-ui', json=event_input('busy-run')).status_code == 200
        aid, busy_id = latest_proposal()
        assert '工作台正忙' in assistant_row(aid)['content']
        with use_workspace(1), connect() as conn:
            assert conn.execute('SELECT COUNT(*) FROM conversations').fetchone()[0] == conversations_before
            assert conn.execute("SELECT COUNT(*) FROM image_studio_tasks WHERE status='failed'").fetchone()[0] == 3
    finally:
        with use_workspace(1):
            studio.release_edit('other-image-operation')

    repeat = '再生成一张'
    expected_prompt = f'{IMAGE_REPEAT_PREFIX}生成一张猫咪海报{IMAGE_REPEAT_SUFFIX}'
    retry_input = event_input('uncertain-repeat')
    retry_input['messages'][0]['content'] = repeat
    with use_workspace(1), connect() as conn:
        conn.execute("UPDATE image_studio_tasks SET status='uncertain' WHERE id=?", (busy_id,))
    assert owner.post('/ag-ui', json=retry_input).status_code == 200
    messages = owner.get(f'/chat/messages?conversation_id={cid}').json()
    assert '结果尚未确认' in messages[-1]['content']
    assert not provider_calls and text_calls == ['写一句文案'] * 3
    with use_workspace(1), connect() as conn:
        conn.execute("UPDATE image_studio_tasks SET status='failed' WHERE id=?", (busy_id,))
    retry_input['runId'] = 'image-run'
    assert owner.post('/ag-ui', json=retry_input).status_code == 200
    aid, rid = latest_proposal()
    with owner:
        assert owner.portal.call(wait_for_status, rid) == 'done'
        assert owner.get(f'/image-studio/tasks/{rid}').status_code == 200
        # 重连已完成的结果只回放保存的回复，不会重新提交图片任务。
        assert owner.post('/ag-ui', json=retry_input).status_code == 200
    assert len(provider_calls) == 1
    assert provider_calls[0].image_generation is True
    assert [message.content for message in provider_calls[0].messages if message.role == 'user'] == [expected_prompt]
    row = assistant_row(aid)
    assert row['content'] == ''
    assert json.loads(row['payload_json'])['image_proposal'] == {'request_id': rid, 'prompt': expected_prompt}
    with use_workspace(1), connect() as conn:
        task = conn.execute('SELECT conversation_id,profile_id,size FROM image_studio_tasks WHERE id=?', (rid,)).fetchone()
        assert task['conversation_id'] == cid and task['profile_id'] is None and task['size'] == 'auto'
        assert conn.execute('SELECT message_id FROM chat_image_assets WHERE operation_id=?', (rid,)).fetchone()[0] == aid

    with use_workspace(1), connect() as conn:
        studio_task = conn.execute('SELECT conversation_id,request_hash FROM image_studio_tasks WHERE id=?', (rid,)).fetchone()
        assert studio_task['conversation_id'] == cid
        conn.execute('UPDATE image_studio_tasks SET request_hash=? WHERE id=?', ('unrelated-task', rid))
    with use_workspace(1):
        assert resolve_image_followup(repeat, cid) is None
        with connect() as conn:
            conn.execute('UPDATE image_studio_tasks SET request_hash=? WHERE id=?', (studio_task['request_hash'], rid))
        assert resolve_image_followup(repeat, cid) == expected_prompt
    repeat_input = {'threadId': str(cid), 'runId': 'follow-up', 'state': {},
                    'messages': [{'id': 'repeat', 'role': 'user', 'content': repeat}],
                    'tools': [], 'context': [], 'forwardedProps': {}}
    assert owner.post('/ag-ui', json=repeat_input).status_code == 200
    _, rid2 = latest_proposal()
    with owner:
        assert owner.portal.call(wait_for_status, rid2) == 'done'
        assert owner.get(f'/image-studio/tasks/{rid2}').status_code == 200
    assert len(provider_calls) == 2
    assert [message.content for message in provider_calls[1].messages if message.role == 'user'] == [expected_prompt]
    messages = owner.get(f'/chat/messages?conversation_id={cid}').json()
    assert messages[-1]['payload']['image_proposal'] == {'request_id': rid2, 'prompt': expected_prompt}
    assert text_calls == ['写一句文案'] * 3

    # Restore is allowed to recreate chat text and arbitrary presentation payloads,
    # but it cannot recreate the server-owned binding (even with the old IDs).
    forged_id = str(uuid4())
    restored = owner.post('/chat/messages/restore', json={'conversation_id': cid, 'messages': [
        {'id': aid, 'role': 'assistant', 'content': '替换建议', 'payload': {
            'agent': {'status': 'done'}, 'image_proposal': {'request_id': forged_id, 'prompt': '偷偷画一张图'},
            'image_edit_source': {'kind': 'attachment', 'id': 'other'}, 'chat_image_request_id': forged_id,
        }},
    ]})
    assert restored.status_code == 200, restored.text
    restored_message = next(m for m in owner.get(f'/chat/messages?conversation_id={cid}').json() if m['id'] == aid)
    assert restored_message['payload'] == {'agent': {'status': 'done'}}
    with use_workspace(1):
        assert resolve_image_followup(repeat, cid) == expected_prompt
    with use_workspace(1), connect() as conn:
        # 恢复只会连带删除被覆盖消息上的提案；更早的请求记录保持原样。
        assert conn.execute('SELECT COUNT(*) FROM chat_image_proposals').fetchone()[0] == 3
        assert conn.execute('SELECT COUNT(*) FROM chat_image_operations').fetchone()[0] == 2
    assert len(provider_calls) == 2


def test_chat_and_studio_thumbnail_sizes_preserve_private_originals(clients):
    owner, other = clients
    with use_workspace(1):
        cid = create_conversation('图片预览')['id']
        asset, original = _image('preview', cid, dimensions=(1800, 1350))
    work = owner.post(f"/image-studio/works/{asset['id']}").json()
    for base in (f"/chat-assets/{asset['id']}", f"/image-studio/works/{work['id']}"):
        for query, expected in [
            ('?size=1600', (1600, 1200)), ('?size=480', (480, 360)), ('', (853, 640)),
        ]:
            preview = owner.get(f'{base}/thumbnail{query}')
            assert preview.headers['content-type'] == 'image/webp'
            assert preview.headers['cache-control'] == 'no-store'
            assert Image.open(BytesIO(preview.content)).size == expected
        assert owner.get(f'{base}/thumbnail?size=9999').status_code == 422
        assert other.get(f'{base}/thumbnail?size=1600').status_code == 404
        assert owner.get(f'{base}/file').content == original
    assert owner.delete(f'/conversations/{cid}').status_code == 200
    assert owner.get(f"/chat-assets/{asset['id']}/thumbnail?size=480").status_code == 404


def test_image_warmup_drops_overflow_without_delaying_generation(clients, monkeypatch):
    from threading import BoundedSemaphore, Event
    from app.chat import image_assets

    # 占住预热线程，先让两次真实生成返回，再允许它读取已提交的图片。
    release = Event()
    opened = []
    original_open = Image.open

    def track_open(source, *args, **kwargs):
        if getattr(source, 'suffix', None) == '.png' and root in source.parents:
            opened.append(source)
        return original_open(source, *args, **kwargs)

    with ThreadPoolExecutor(max_workers=1) as pool:
        monkeypatch.setattr(image_assets, '_WARMUP_POOL', pool)
        monkeypatch.setattr(image_assets, '_WARMUP_SLOTS', BoundedSemaphore(1))
        blocked = pool.submit(release.wait, 10)
        try:
            with use_workspace(1) as root:
                cid = create_conversation('预热')['id']
                _image('warm', cid, dimensions=(960, 540))
                _image('overflow', cid, dimensions=(300, 200))
            assert not blocked.done()
            assert not list(root.rglob('*.webp'))
            monkeypatch.setattr(Image, 'open', track_open)
        finally:
            release.set()
    assert len(opened) == 1
    assert sorted(Image.open(p).size for p in root.rglob('*.webp')) == [(480, 270), (960, 540)]


def test_image_warmup_never_copies_explicit_db_assets_to_active_workspace(clients, monkeypatch):
    from app.chat import image_assets

    with use_workspace(2):
        db_path = resolve_db_path()
        begin_generation('explicit', create_conversation('独立库')['id'], {'model_name': 'test'})
    buf = BytesIO()
    Image.new('RGB', (120, 80)).save(buf, 'PNG')
    response = ModelResponse(images=[ModelImageOutput(item_id='output', base64_data=base64.b64encode(buf.getvalue()).decode())])
    with use_workspace(1) as root, ThreadPoolExecutor(max_workers=1) as pool:
        monkeypatch.setattr(image_assets, '_WARMUP_POOL', pool)
        result = persist_images('explicit', response, 'test', db_path)
    assert image_assets.asset_file(result['assets'][0]['id'], db_path)[0].read_bytes() == buf.getvalue()
    assert not list(root.rglob('*.webp'))


def test_warmup_does_not_cache_old_pixels_under_new_file_version(tmp_path, monkeypatch):
    from app.chat import image_assets

    path = tmp_path / 'page.png'
    Image.new('RGB', (200, 100)).save(path)
    original = image_assets._render_thumbnail

    def replace_after_first_size(image, bounds):
        if bounds == (480, 480):
            Image.new('RGB', (320, 180)).save(path)
        return original(image, bounds)

    monkeypatch.setattr(image_assets, '_render_thumbnail', replace_after_first_size)
    with use_workspace(1, tmp_path):
        with ThreadPoolExecutor(max_workers=1) as pool:
            monkeypatch.setattr(image_assets, '_WARMUP_POOL', pool)
            image_assets.warm_thumbnails(lambda: path, (480, 1600))
        preview = image_assets.image_file_thumbnail(path, size=1600)
        assert Image.open(BytesIO(preview)).size == (320, 180)


def test_concurrent_thumbnail_requests_encode_once(tmp_path, monkeypatch):
    from threading import Barrier
    from app.chat import image_assets

    path = tmp_path / 'concurrent.png'
    Image.new('RGB', (1800, 1200), 'red').save(path)
    start = Barrier(4)
    rendered = []
    original = image_assets._decode_thumbnail

    def decode(source):
        if source == path:
            rendered.append(source)
        return original(source)

    def preview(_):
        with use_workspace(1, tmp_path):
            start.wait(timeout=5)
            return image_assets.image_file_thumbnail(path, size=480)

    monkeypatch.setattr(image_assets, '_decode_thumbnail', decode)
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert len(set(pool.map(preview, range(4)))) == 1
    assert rendered == [path]


def test_thumbnail_cache_reuses_webp_and_invalidates_changed_source(tmp_path, monkeypatch):
    from app.chat import image_assets

    with use_workspace(1, tmp_path):
        path = tmp_path / 'page.png'
        Image.new('RGB', (100, 50), 'red').save(path)
        first = image_assets.image_file_thumbnail(path)
        assert [entry.read_bytes() for entry in tmp_path.rglob('*.webp')] == [first]
        with monkeypatch.context() as patch:
            patch.setattr(Image, 'open', lambda *_: pytest.fail('缓存命中不应解码原图'))
            assert image_assets.image_file_thumbnail(path) == first
        monkeypatch.setattr(image_assets, '_THUMBNAILS_PER_BUCKET', 1)
        Image.new('RGB', (200, 100), 'blue').save(path)
        updated = image_assets.image_file_thumbnail(path)
        assert Image.open(BytesIO(updated)).size == (200, 100)
        assert [entry.read_bytes() for entry in tmp_path.rglob('*.webp')] == [updated]


def test_library_image_thumbnail_is_bounded_and_owner_only(clients):
    owner, other = clients
    buf = BytesIO()
    Image.new('RGB', (2000, 1000), 'green').save(buf, 'PNG')
    image = owner.post('/library/sources/import', files={'files': ('photo.png', buf.getvalue(), 'image/png')},
                       data={'enabled': 'false'}).json()['results'][0]['source']
    response = owner.get(f"/library/sources/{image['id']}/thumbnail")
    assert response.status_code == 200 and response.headers['content-type'] == 'image/webp'
    assert Image.open(BytesIO(response.content)).size == (480, 240)
    preview = owner.get(f"/library/sources/{image['id']}/thumbnail", params={'size': '1600'})
    assert Image.open(BytesIO(preview.content)).size == (1600, 800)
    assert other.get(f"/library/sources/{image['id']}/thumbnail").status_code == 404
    text = owner.post('/library/sources/import', files={'files': ('notes.txt', '正文'.encode(), 'text/plain')},
                      data={'enabled': 'false'}).json()['results'][0]['source']
    assert owner.get(f"/library/sources/{text['id']}/thumbnail").status_code == 404


def test_studio_history_edit_archive_and_isolation(clients):
    owner, other = clients
    with use_workspace(1):
        cid = create_conversation('图片创作')['id']
        asset, original = _image('generation', cid)
        _image('normal-chat', create_conversation('聊天')['id'], studio=False)
    base = '/image-studio'
    first = owner.get(f'{base}/history').json()
    assert [t['id'] for t in first['items']] == ['generation']
    assert first['items'][0]['assets'][0] == asset
    assert first['items'][0]['size'] == '1536x1024' and first['items'][0]['created_at'].endswith('Z')
    assert not first['has_more']
    assert other.get(f'{base}/history').json() == {'items': [], 'has_more': False}
    assert other.get(f'{base}/tasks/generation').status_code == 404
    assert other.post(f"{base}/works/{asset['id']}").status_code == 404

    edit_id = str(uuid4())
    edit = {'operation_id': edit_id, 'mode': 'resize', 'width': 64, 'height': 32}
    url = f"/chat-assets/{asset['id']}/edits"
    edited = owner.post(url, json=edit)
    assert edited.status_code == 200, edited.text
    output = edited.json()['assets'][0]
    assert owner.post(url, json=edit).json()['assets'][0]['id'] == output['id']
    version = owner.get(f'{base}/tasks/{edit_id}').json()
    assert version['status'] == 'done'
    assert version['source_asset_id'] == asset['id'] and version['assets'] == [output]
    assert version['conversation_id'] == cid and version['model_name'] == 'local-resize'
    assert owner.get(f'{base}/history', params={'limit': 1, 'status': 'done'}).json()['has_more']
    result = owner.get(f'{base}/history', params={'q': 'first STUDIO 猫', 'status': 'done'}).json()
    assert [t['id'] for t in result['items']] == ['generation']
    assert owner.get(f'{base}/history', params={'q': '%'}).json()['items'] == []
    assert len(owner.get(f'{base}/history', params={'offset': 1}).json()['items']) == 1

    save_url = f"{base}/works/{asset['id']}"
    with ThreadPoolExecutor(max_workers=3) as pool:
        saved = list(pool.map(lambda _: owner.post(save_url), range(3)))
    assert {r.status_code for r in saved} == {200}
    work = saved[0].json()
    assert all(r.json() == work for r in saved)
    assert owner.get(f'{base}/works').json()['items'] == [work]
    with use_workspace(1), connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM library_sources WHERE source_uri LIKE 'image-studio:%'").fetchone()[0] == 1
    assert owner.delete(f'/conversations/{cid}').status_code == 200
    assert owner.get(f'{base}/history').json()['items'] == []
    assert owner.post(save_url).json() == work  # idempotent even after source deletion
    file_url = f"{base}/works/{work['id']}/file"
    thumb_url = f"{base}/works/{work['id']}/thumbnail"
    assert owner.get(file_url).content == original
    assert owner.get(thumb_url).headers['content-type'] == 'image/webp'
    assert owner.get(f"/chat-assets/{asset['id']}/file").status_code == 404
    assert other.get(f'{base}/works').json()['items'] == []
    assert other.get(file_url).status_code == other.get(thumb_url).status_code == 404
    owner.headers.pop('Authorization')
    assert owner.get(file_url).status_code == owner.get(f'{base}/history').status_code == 401


def test_read_projection_stale_running_and_filters(clients, monkeypatch):
    from app.chat import studio_generate
    owner, _ = clients
    with use_workspace(1), connect() as conn:
        cid = conn.execute('SELECT id FROM conversations LIMIT 1').fetchone()[0]
        conn.executemany('INSERT INTO image_studio_tasks (id,request_hash,conversation_id,prompt,status,error) '
                         'VALUES (?,\'hash\',?,\'海报\',?,?)',
                         [('live', cid, 'running', ''), ('orphan', cid, 'running', ''), ('reject', cid, 'failed', '模型拒绝请求')])
    monkeypatch.setattr(studio_generate, 'current_task_id', lambda: 'live')
    for status, task_id in [('running', 'live'), ('uncertain', 'orphan'), ('failed', 'reject')]:
        page = owner.get('/image-studio/history', params={'q':'海报', 'status':status, 'limit':1}).json()
        assert not page['has_more']
        assert page['items'][0]['id'] == task_id and page['items'][0]['status'] == status
        assert owner.get(f'/image-studio/tasks/{task_id}').json() == page['items'][0]
    with use_workspace(1), connect() as conn:
        # A process-local read cannot mutate another worker's receipt or resend it.
        assert conn.execute("SELECT status FROM image_studio_tasks WHERE id='orphan'").fetchone()[0] == 'running'
    assert owner.get('/image-studio/history?limit=99999').status_code == 422


@pytest.mark.parametrize('sent,expected', [(True, 'uncertain'), (False, 'failed')])
def test_studio_edit_error_does_not_repeat(clients, monkeypatch, sent, expected):
    from app.chat import image_editing
    from app.models import ModelProviderError
    owner, _ = clients
    with use_workspace(1):
        asset, _ = _image('original', create_conversation('图片创作')['id'])
    calls = []

    async def fail(path, request, connection, prompt, mark_submitted, *, size=None):
        if sent:
            mark_submitted()
        calls.append(prompt)
        raise ModelProviderError('request_timeout', '测试模拟的服务异常')

    monkeypatch.setattr(image_editing, '_render_edit', fail)
    monkeypatch.setattr(image_editing, 'bind_image_selection', lambda *args, **kwargs: {
        'profile_id': 'p', 'profile_revision': 1, 'connection_id': 'c', 'connection_revision': 1,
        'model_name': 'test', 'model_protocol': 'images', 'model_base_url': 'https://test.invalid'})
    edit_id = str(uuid4())
    payload = {'mode': 'edit', 'operation_id': edit_id, 'prompt': '变橙色'}
    url = f"/chat-assets/{asset['id']}/edits"
    assert owner.post(url, json=payload).status_code == 502
    replay = owner.post(url, json=payload)
    assert replay.status_code == (409 if sent else 502)
    assert len(calls) == 1
    task = owner.get(f'/image-studio/tasks/{edit_id}').json()
    assert task['status'] == expected and task['source_asset_id'] == asset['id'] and not task['assets']
    assert not owner.get('/image-studio/history?status=running').json()['items']


def test_studio_cross_service_edit_requires_current_confirmation(clients, monkeypatch):
    from app.agent.model_catalog import create_model_connection, get_model_catalog

    owner, other = clients
    with use_workspace(1):
        source, original = _image('unbound', create_conversation('图片创作')['id'])
        for name in ('工作室 A', '工作室 B'):
            create_model_connection({'name': name, 'api_key': 'fixture', 'model_name': 'gpt-image-2',
                                     'model_protocol': 'images', 'model_base_url': 'https://test.invalid'})
        chosen = next(p['id'] for p in get_model_catalog()['profiles'] if p['model_name'] == 'gpt-image-2')
    edit = AsyncMock(return_value=ModelResponse(images=[ModelImageOutput(
        item_id='edited', base64_data=base64.b64encode(original).decode())]))
    monkeypatch.setattr('app.models.openai_images.OpenAIImagesProvider.edit_image', edit)
    query = {'operation': 'image.edit', 'asset_id': source['id'], 'profile_id': chosen}
    assert other.post('/agent/model-selection/preview', json=query).status_code == 404
    preview = owner.post('/agent/model-selection/preview', json=query).json()
    assert preview['requires_confirmation'] is True
    assert {item['service_name'] for item in preview['candidates']} == {'工作室 A', '工作室 B'}
    request = {'operation_id': str(uuid4()), 'mode': 'edit', 'prompt': '改为暖色', 'profile_id': chosen}
    url = f"/chat-assets/{source['id']}/edits"
    rejected = owner.post(url, json={**request, 'confirm_data_boundary': True})
    assert rejected.json()['detail']['code'] == 'image_data_boundary_confirmation_required'
    stale = owner.post(url, json={**request, 'comparison_key': '0' * 64, 'confirm_data_boundary': True})
    assert stale.json()['detail']['code'] == 'model_selection_changed'
    edit.assert_not_awaited()
    result = owner.post(url, json={**request, 'comparison_key': preview['comparison_key'], 'confirm_data_boundary': True})
    assert result.status_code == 200, result.text
    replay = owner.post(url, json=request)
    assert replay.json()['assets'] == result.json()['assets']
    edit.assert_awaited_once()
    task = owner.get(f"/image-studio/tasks/{request['operation_id']}").json()
    assert task['service_name'] == preview['selection']['service_name'] and task['selection_reason'] == '本次指定'


def test_generation_only_model_is_not_eligible_for_studio_edit(clients, monkeypatch):
    from app.agent.model_catalog import create_model_connection, get_model_catalog

    owner, _ = clients
    with use_workspace(1):
        source, _ = _image('generation-only', create_conversation('图片创作')['id'])
        create_model_connection({'name': '出图服务', 'api_key': 'fixture', 'model_name': 'dall-e-3',
                                 'model_protocol': 'images', 'model_base_url': 'https://api.openai.com/v1'})
        profile_id = next(p['id'] for p in get_model_catalog()['profiles'] if p['model_name'] == 'dall-e-3')

    edit = AsyncMock()
    monkeypatch.setattr('app.models.openai_images.OpenAIImagesProvider.edit_image', edit)
    options = owner.get('/image-studio/options').json()
    model = next(m for m in options['models'] if m['id'] == profile_id)
    assert model['capabilities'] == {'generate': {'sizes': ['auto', '1024x1024']}, 'edit': None}
    assert options['can_edit'] is False

    preview = '/agent/model-selection/preview'
    generate = owner.post(preview, json={'operation': 'image.generate', 'profile_id': profile_id}).json()
    assert generate['eligible'] is True and generate['selection']['profile_id'] == profile_id
    edit_preview = {'operation': 'image.edit', 'asset_id': source['id']}
    for query in (edit_preview, {**edit_preview, 'profile_id': profile_id}):
        result = owner.post(preview, json=query).json()
        assert result['eligible'] is False and result['selection'] is None
        candidate = next(c for c in result['candidates'] if c['profile_id'] == profile_id)
        assert candidate['eligible'] is False
        assert candidate['reason_code'] == 'operation_unsupported'
        assert result['reason_code'] == 'operation_unsupported'

    response = owner.post(f"/chat-assets/{source['id']}/edits", json={
        'operation_id': str(uuid4()), 'mode': 'edit', 'prompt': '改为暖色', 'profile_id': profile_id,
    })
    assert response.status_code == 400, response.text
    assert '不支持图片编辑' in response.json()['detail']
    edit.assert_not_awaited()


def test_studio_edit_preserves_supported_original_size(clients, monkeypatch):
    owner, _ = clients
    with use_workspace(1):
        source, original = _image('landscape', create_conversation('图片创作')['id'], dimensions=(1536, 1024))
    monkeypatch.setattr('app.chat.image_editing.bind_image_selection', lambda *args, **kwargs: {
        'profile_id': 'p', 'profile_revision': 1, 'connection_id': 'c', 'connection_revision': 1,
        'model_name': 'gpt-image-2', 'model_protocol': 'images', 'api_key': 'fixture', 'model_base_url': 'https://test.invalid',
    })
    edit = AsyncMock(return_value=ModelResponse(images=[ModelImageOutput(
        item_id='edited', base64_data=base64.b64encode(original).decode())]))
    monkeypatch.setattr('app.models.openai_images.OpenAIImagesProvider.edit_image', edit)
    edit_id = str(uuid4())
    request = {'operation_id': edit_id, 'mode': 'edit', 'prompt': '把配色改暖'}
    result = owner.post(f"/chat-assets/{source['id']}/edits", json=request)
    assert result.status_code == 200, result.text
    edit.assert_awaited_once()
    assert edit.call_args.kwargs['size'] == '1536x1024'
    receipt = owner.get(f'/image-studio/tasks/{edit_id}').json()
    assert receipt['size'] == '1536x1024' and receipt['source_asset_id'] == source['id']
    assert owner.get(f"/chat-assets/{source['id']}/file").content == original


def test_v44_upgrade_imports_only_linked_legacy_studio_history(tmp_path):
    from app.chat import studio_library
    with use_workspace(1, tmp_path/'owner'):
        init_db()
        for run, title, text in [('legacy','图片创作','请生成一张图片：\n\n猫'),
                                 ('chat','图片创作','随便画一张图'),
                                 ('other','其他话题','请生成一张图片：\n\n猫')]:
            cid = create_conversation(title)['id']
            asset, _ = _image(run, cid, studio=False)
            with connect() as conn:
                um = conn.execute("INSERT INTO chat_messages(role,content,conversation_id) VALUES ('user',?,?)", (text,cid)).lastrowid
                am = conn.execute("INSERT INTO chat_messages(role,content,conversation_id) VALUES ('assistant','',?)", (cid,)).lastrowid
                conn.execute('UPDATE chat_image_assets SET message_id=? WHERE id=?', (am, asset['id']))
                conn.execute("INSERT INTO agent_execution_runs(run_id,user_content,conversation_id,user_message_id,assistant_message_id,status) VALUES (?,?,?,?,?,'completed')", (run,text,cid,um,am))
            if run == 'legacy':
                from app.chat.image_editing import edit_generated_image, ImageEditIn
                import asyncio
                edit_id = uuid4()
                asyncio.run(edit_generated_image(asset['id'], ImageEditIn(operation_id=edit_id, mode='resize', width=64, height=32)))
        with connect() as conn:
            conn.execute('DROP TABLE image_studio_tasks')
            conn.execute('DROP TABLE image_studio_works')
            conn.execute('DROP TABLE chat_image_proposals')
            conn.execute('UPDATE schema_migrations SET version=44, name=?', ('ppt_definite_failure_retry',))
        init_db(resolve_db_path())
        records = {r['id']: r for r in studio_library.history()['items']}
        assert set(records) == {'legacy',str(edit_id)}
        assert records['legacy']['prompt'] == '猫'
        assert records[str(edit_id)]['source_asset_id'] == records['legacy']['assets'][0]['id']
        assert (resolve_db_path().parent / '.upgrade-backups' / f'before-schema-v{DB_SCHEMA_VERSION}' / resolve_db_path().name).is_file()
