import asyncio
import base64
import json
import multiprocessing
import os
from contextlib import asynccontextmanager
from io import BytesIO
from unittest.mock import AsyncMock, patch

from ag_ui.core import RunAgentInput

import pytest
from fastapi import HTTPException
from PIL import Image

from app import db
from app.agent import image_review
from app.agent.run_store import AgentRunStore
from app.chat import execution, studio_generate
from app.chat.contracts import ChatMessageIn
from app.chat.conversations import create_conversation
from app.chat.image_skill import prepare_image_skill
from app.domain import ModelResponse
from app.domain.agent import ModelImageOutput
from app.main import app
from app.models.openai_images import OpenAIImagesProvider
from app.workspace import current_workspace_root, use_workspace, workspace_db_path
from api_client import create_authenticated_client
from test_chat_image_edit import source  # noqa: F401


def _run(client, conversation, run_id, prompt, attachment=None):
    forwarded = {'skillId': 'imagegen'}
    if attachment:
        forwarded.update(attachmentIds=[attachment], visionAttachmentIds=[attachment])
    return client.post('/ag-ui', json={
        'threadId': str(conversation), 'runId': run_id, 'state': {}, 'tools': [], 'context': [],
        'messages': [{'id': 'input', 'role': 'user', 'content': prompt}], 'forwardedProps': forwarded,
    })


def test_ambiguous_or_discussion_is_not_a_paid_request():
    for text in ('怎么画图？', '分析这张图', '先不要生成图片'):
        request, notice = prepare_image_skill(1, text, [])
        assert request is None and notice


def test_reference_and_edit_are_distinct(source):
    conversation, attachment, _, _ = source
    inputs = [{'kind': 'image', 'id': attachment, 'vision_status': 'consented'}]
    for text, expected in (('参考这张图，做一张海报', 'generate'), ('把背景换成蓝色', 'edit')):
        request, notice = prepare_image_skill(conversation, text, inputs)
        assert not notice and request['mode'] == expected
        assert request['source']['id'] == attachment
        assert text in request['prompt']


@pytest.mark.parametrize('verdict', ['pass', 'needs_revision', 'unverified'])
def test_image_skill_publishes_checked_asset_in_original_run(tmp_path, monkeypatch, verdict):
    monkeypatch.setattr(db, 'DB_PATH', tmp_path / 'test.db')
    db.init_db(db.DB_PATH)
    conversation = create_conversation('生图')['id']
    image = BytesIO()
    Image.new('RGB', (2, 2), 'blue').save(image, format='PNG')
    output = ModelImageOutput(item_id='image', base64_data=base64.b64encode(image.getvalue()).decode())
    generate = AsyncMock(return_value=ModelResponse(images=[output]))
    monkeypatch.setattr(OpenAIImagesProvider, 'generate', generate)
    connection = {'api_key': 'fixture', 'model_name': 'gpt-image-1', 'model_protocol': 'images',
                  'model_base_url': 'https://model.invalid/v1'}
    monkeypatch.setattr(studio_generate, 'bind_image_selection', lambda *args, **kwargs: connection)

    monkeypatch.setattr(image_review, '_review_connection', lambda _: connection)

    async def review(_connection, request):
        user_message = request.messages[-1]
        assert '夏日' in user_message.content
        [image_url] = user_message.payload['image_urls']
        assert base64.b64decode(image_url.split(',', 1)[1]) == image.getvalue()
        with db.connect() as conn:
            row = conn.execute('SELECT message_id FROM chat_image_assets WHERE conversation_id=?', (conversation,)).fetchone()
            assert row and row['message_id'] is None
        if verdict == 'unverified':
            return ModelResponse(content='invalid review result')
        return ModelResponse(content=json.dumps({'images': [{
            'image': 1,
            **{criterion: {'status': verdict, 'evidence': '图中呈蓝色'} for criterion in ('subject', 'composition', 'text')},
        }]}))

    check = AsyncMock(side_effect=review)
    monkeypatch.setattr(image_review, 'request_image_skill_model', check)
    outcome = {'pass': '画面文字已检查', 'needs_revision': '视觉检查发现需要修改', 'unverified': '视觉检查未能完成'}[verdict]
    with create_authenticated_client(app) as client:
        response = _run(client, conversation, 'image-skill-demo', '画一张夏日海报，生成后检查画面文字')
        assert response.status_code == 200, response.text
        assert '成品已就绪' in response.text and '正在检查主体' in response.text
        assert outcome in response.text and 'RUN_FINISHED' in response.text
        replay = _run(client, conversation, 'image-skill-demo', '画一张夏日海报，生成后检查画面文字')
        assert replay.status_code == 200 and outcome in replay.text
    generate.assert_awaited_once()
    check.assert_awaited_once()
    with db.connect() as conn:
        rows = conn.execute('SELECT id,role,payload_json FROM chat_messages WHERE conversation_id=? ORDER BY id', (conversation,)).fetchall()
        assert [row['role'] for row in rows] == ['user', 'assistant']
        assert json.loads(rows[1]['payload_json'])['agent']['assets'][0]['id']
        assert conn.execute('SELECT message_id FROM chat_image_assets').fetchone()[0] == rows[1]['id']


@pytest.fixture
def recovery_case(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'DB_PATH', tmp_path / 'test.db')
    root = tmp_path / 'workspace'
    root.mkdir()
    db.init_db(workspace_db_path(root))
    connection = {'api_key': 'fixture', 'model_name': 'gpt-image-1', 'model_protocol': 'images',
                  'model_base_url': 'https://model.invalid/v1'}
    monkeypatch.setattr(studio_generate, 'bind_image_selection', lambda *args, **kwargs: connection)
    image = BytesIO()
    Image.new('RGB', (2, 2), 'blue').save(image, format='PNG')
    generate = AsyncMock(return_value=ModelResponse(images=[ModelImageOutput(
        item_id='one', base64_data=base64.b64encode(image.getvalue()).decode(),
    )]))
    monkeypatch.setattr(OpenAIImagesProvider, 'generate', generate)
    check = AsyncMock(return_value={'status': 'unverified', 'checks': []})
    monkeypatch.setattr(image_review, 'review_image_assets', check)
    with use_workspace(1, root):
        yield create_conversation('生图恢复')['id'], connection, generate, check


async def _stream_image(conversation, run_id):
    return await execution.stream_chat_response(
        ChatMessageIn(conversation_id=conversation, content='画一张夏日海报，生成后检查画面文字', skill_id='imagegen'),
        ag_ui_input=RunAgentInput(thread_id=str(conversation), run_id=run_id, state={}, messages=[], tools=[], context=[],
                                  forwarded_props={}),
    )


def _crash_image_worker(root, conversation, run_id, connection, registered):
    async def crash(task_id, cid, selection, *_args, **_kwargs):
        if registered:
            studio_generate.begin_generation(task_id, cid, selection, agent_run_id=run_id)
        os._exit(23)

    async def run():
        stream = await _stream_image(conversation, run_id)
        async for _ in stream.body_iterator:
            pass

    with (
        use_workspace(1, root),
        patch.object(studio_generate, 'bind_image_selection', return_value=connection),
        patch.object(studio_generate, '_execute', crash),
    ):
        asyncio.run(run())


@pytest.mark.parametrize('registered', [False, True])
def test_image_skill_restart_recovers_only_before_send_registration(recovery_case, registered):
    conversation, connection, generate, check = recovery_case
    run_id = 'image-restart'
    store = AgentRunStore()
    process = multiprocessing.get_context('spawn').Process(
        target=_crash_image_worker, args=(current_workspace_root(), conversation, run_id, connection, registered),
    )
    process.start()
    try:
        process.join(25)
        assert process.exitcode == 23
    finally:
        if process.is_alive():
            process.kill()
            process.join()
        process.close()
    with db.connect() as conn:
        assert conn.execute('SELECT COUNT(*) FROM image_studio_tasks').fetchone()[0] == 1
        assert conn.execute('SELECT COUNT(*) FROM chat_image_operations').fetchone()[0] == int(registered)

    async def run():
        assert store.interrupt_active_runs() == 1
        assert execution.current_durable_agent_run(conversation)['run']['can_resume'] is True
        stream = await _stream_image(conversation, run_id)
        with pytest.raises(HTTPException) as conflict:
            await _stream_image(conversation, run_id)
        assert conflict.value.status_code == 409
        body = ''.join([part async for part in stream.body_iterator])
        assert ('未自动重新提交' if registered else '成品已就绪') in body
        replay = await _stream_image(conversation, run_id)
        assert [part async for part in replay.body_iterator]

    asyncio.run(run())
    assert generate.await_count == check.await_count == int(not registered)
    with db.connect() as conn:
        assert conn.execute('SELECT COUNT(*) FROM image_studio_tasks').fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM chat_messages WHERE role='assistant'").fetchone()[0] == 1


def test_image_skill_lost_provider_response_remains_uncertain_on_replay(recovery_case):
    conversation, _, generate, check = recovery_case
    run_id = 'image-response-lost'
    generate.side_effect = TimeoutError()

    async def run():
        for _ in range(2):
            stream = await _stream_image(conversation, run_id)
            assert '暂未确认生成结果' in ''.join([part async for part in stream.body_iterator])

    asyncio.run(run())
    generate.assert_awaited_once()
    check.assert_not_awaited()
    with db.connect() as conn:
        assert conn.execute('SELECT status FROM image_studio_tasks').fetchone()[0] == 'uncertain'
        assert conn.execute('SELECT COUNT(*) FROM chat_image_operations').fetchone()[0] == 1


@pytest.mark.parametrize('explicit_stop', [False, True])
def test_image_skill_distinguishes_disconnect_and_explicit_stop(recovery_case, explicit_stop):
    conversation, _, generate, check = recovery_case
    run_id = 'image-disconnect'
    store = AgentRunStore()

    async def run():
        checking = asyncio.Event()

        async def hang_first_check(*args, **kwargs):
            if check.await_count == 1:
                checking.set()
                await asyncio.Event().wait()
            return {'status': 'unverified', 'checks': []}

        check.side_effect = hang_first_check
        stream = await _stream_image(conversation, run_id)
        disconnect = asyncio.Event()

        async def receive():
            await disconnect.wait()
            return {'type': 'http.disconnect'}

        async def send(message):
            body = message.get('body', b'')
            data_line = next((line for line in body.splitlines() if line.startswith(b'data: ')), None)
            if data_line is None:
                return
            event = json.loads(data_line[6:])
            if event.get('name') != 'tuantuan.agent_event' or event['value']['tool_name'] != 'image_review':
                return
            await asyncio.wait_for(checking.wait(), timeout=2)
            if explicit_stop:
                assert (await execution.cancel_current_agent_task(conversation))['cancelled']
                return
            disconnect.set()

        try:
            await asyncio.wait_for(stream({'type': 'http', 'asgi': {'spec_version': '2.3'}}, receive, send), timeout=5)
            if not explicit_stop:
                worker = execution._active_chat_runs.get(execution._chat_run_key(conversation))
                assert worker is not None and not worker.done()
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)
            with db.connect() as conn:
                image_id = conn.execute('SELECT id FROM chat_image_assets').fetchone()[0]
            assert store.get_run(run_id)['status'] == ('cancelled' if explicit_stop else 'interrupted')
            replay = await _stream_image(conversation, run_id)
            body = ''.join([part async for part in replay.body_iterator])
            assert ('已停止等待或检查图片' if explicit_stop else image_id) in body
        finally:
            execution._active_run_hubs.clear()

    asyncio.run(run())
    generate.assert_awaited_once()
    assert check.await_count == (1 if explicit_stop else 2)


def test_image_skill_replays_saved_review_after_reply_save_failure(recovery_case, monkeypatch):
    conversation, _, generate, check = recovery_case
    run_id = 'image-reply-save'
    store = AgentRunStore()

    async def run():
        with monkeypatch.context() as patch:
            patch.setattr(execution, 'persist_run_result', lambda *args: None)
            stream = await _stream_image(conversation, run_id)
            assert 'run_result_persist_failed' in ''.join([part async for part in stream.body_iterator])
        recorded = store.get_run(run_id)
        assert recorded['status'] == 'completed' and recorded['assistant_message_id'] is None
        assert execution.current_durable_agent_run(conversation)['run']['can_resume'] is True
        asset_id = recorded['result'].assets[0]['id']
        for _ in range(2):
            replay = await _stream_image(conversation, run_id)
            assert asset_id in ''.join([part async for part in replay.body_iterator])
        with db.connect() as conn:
            assert conn.execute("SELECT COUNT(*) FROM chat_messages WHERE role='assistant'").fetchone()[0] == 1
            assert conn.execute('SELECT message_id FROM chat_image_assets WHERE id=?', (asset_id,)).fetchone()[0] == store.get_run(run_id)['assistant_message_id']

    asyncio.run(run())
    generate.assert_awaited_once()
    check.assert_awaited_once()


def test_stop_before_send_registration_prevents_provider_call(recovery_case, monkeypatch):
    conversation, _, generate, check = recovery_case
    run_id = 'image-stop-before-send'
    open_generation = studio_generate._open_generation

    async def run():
        opening = asyncio.Event()
        release = asyncio.Event()

        @asynccontextmanager
        async def pause_before_send(*args, **kwargs):
            async with open_generation(*args, **kwargs) as renderer:
                opening.set()
                await release.wait()
                yield renderer

        monkeypatch.setattr(studio_generate, '_open_generation', pause_before_send)
        stream = await _stream_image(conversation, run_id)
        await asyncio.wait_for(opening.wait(), timeout=2)
        assert (await execution.cancel_current_agent_task(conversation))['cancelled']
        release.set()
        assert [part async for part in stream.body_iterator]
        await asyncio.sleep(0)
        replay = await _stream_image(conversation, run_id)
        assert [part async for part in replay.body_iterator]

    asyncio.run(run())
    generate.assert_not_awaited()
    check.assert_not_awaited()
    with db.connect() as conn:
        assert conn.execute('SELECT COUNT(*) FROM chat_image_operations').fetchone()[0] == 0
        assert conn.execute('SELECT status FROM agent_execution_runs WHERE run_id=?', (run_id,)).fetchone()[0] == 'cancelled'
