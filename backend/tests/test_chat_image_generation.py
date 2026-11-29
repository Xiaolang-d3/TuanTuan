import asyncio
import base64
import json
from io import BytesIO
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock

import pytest
from PIL import Image

from app.agent.run_store import AgentRunStore
from app.agent.runtime import AgentRuntime
from app.chat.image_assets import (asset_file, asset_thumbnail, begin_generation, delete_images,
                                   image_generation_intent, legacy_image_checkpoint_missing, persist_images,
                                   read_interrupted_direct_image_operation,
                                   with_generation_prompts)
from app.chat.artifacts import SaveArtifactIn, message_artifacts, save_artifact
from app.chat.conversations import create_conversation
from app.chat.service import save_stream_result
from app.db import DB_SCHEMA_VERSION, connect, init_db, json_dump
from app.domain import AgentMessage, AgentRunResult, ModelRequest, ModelResponse
from app.domain.agent import ModelImageOutput
from app.models import ModelProviderError, ModelProviderRegistry
from app.models.auto_negotiating import AutoNegotiatingModelProvider
from app.models.openai_responses import OpenAIResponsesProvider
from app.observability.model_context import public_model_selection
from app.library.sources import delete_source, get_source_asset, get_source_file
from app.tools import ToolRegistry
from app.workspace import use_workspace


def png():
    buf = BytesIO()
    Image.new('RGB', (32, 16), 'blue').save(buf, 'PNG')
    return buf.getvalue()


def response(text=''):
    return ModelResponse(content=text, images=[ModelImageOutput(item_id='ig_mock', base64_data=base64.b64encode(png()).decode())],
                         output_blocks=([{'type': 'text', 'text': text}] if text else []) + [{'type': 'image', 'index': 0}])


@pytest.fixture
def images(tmp_path):
    path = tmp_path / 'images.db'
    init_db(path)
    conversation = create_conversation('生图测试', path)
    return path, conversation['id']


@pytest.mark.parametrize('prompt,expected', [('帮我生成一张图片：海边灯塔', True), ('“请生成这张图片：\n一只蓝色的小狗', True), ('画一只蓝色的猫', True),
    ('Generate an image of a cat', True), ('请解释如何生成图片', False), ('生成图片的原理是什么', False),
    ('总结这份文档\n帮我生成一张图片', False), ('整理成思维导图', False), ('生成一个图表', False),
    ('帮我画个思维导图', False), ('绘制流程图', False), ('可以生成图片吗', False), ('生成图片需要多少钱', False),
    ('生成一张小猫玩小鱼玩具图', True), ('帮我生成一张小猫玩小鱼玩具图', True),
    ('生成一张在清晨暖光的客厅里小猫趴在地毯上玩小鱼玩具的图', True),
    ('能不能帮我生成一张小猫玩小鱼玩具图？', True), ('我想要一张小猫图片', True),
    ('设计一个会员活动banner', True), ('制作一张奶白色会员活动海报', True),
    ('Create a cute cat photo', True), ('Generate image of a cat', True),
    ('Can you draw a picture of a cat?', True),
    ('帮我生成一张小猫图的提示词', False), ('只要提示词，不要生成图片', False),
    ('帮我生成一张小猫图片，只需要提示词', False),
    ('生成一张小猫玩小鱼玩具图\n只需要提示词，不要生成图片', False),
    ('生成一张小猫图片\n先给我提示词', False),
    ('Generate an image prompt for a cat', False), ('Create image generation code', False),
    ('Create a Python script to generate a cat image', False), ('Can you generate an image?', False),
    ('生成一个Python脚本，把小猫画成图片', False), ('生成一份文档介绍图片生成', False),
    ('总结以下文字：生成一张小猫图', False)])
def test_intent(prompt, expected):
    # A question about generating images is not an instruction to buy one.
    assert image_generation_intent(prompt) == expected


@pytest.mark.parametrize('prompt', ['画一下agent智能体常见架构图', '帮我画个思维导图', '绘制流程图'])
def test_selected_image_model_accepts_explicit_diagram_drawing(prompt):
    assert not image_generation_intent(prompt)
    assert image_generation_intent(prompt, image_model_selected=True)


@pytest.mark.parametrize('prompt', ['可以生成图片吗', '生成图片需要多少钱', '请解释如何生成图片',
                                    '总结这份文档\n画一下agent智能体常见架构图', '架构图是什么意思'])
def test_selected_image_model_still_requires_a_current_drawing_instruction(prompt):
    assert not image_generation_intent(prompt, image_model_selected=True)


def test_image_bytes_never_serialized():
    result = response('说明')
    assert 'base64_data' not in result.model_dump_json()
    assert base64.b64encode(png()).decode() not in repr(result)


def test_provider_native_output_order_and_dedup():
    provider = OpenAIResponsesProvider(api_key='test-key', model='grok-4.7', base_url='https://provider.invalid/v1')
    item = NS(type='image_generation_call', id='ig_mock', status='completed', result=base64.b64encode(png()).decode())
    raw = NS(status='completed', output=[NS(type='message', content=[NS(type='output_text', text='前言')]), item, item,
                                        NS(type='message', content=[NS(type='output_text', text='后记')])], usage=None)
    parsed = provider._response_from_response(raw)
    assert parsed.content == '前言\n\n后记' and len(parsed.images) == 1
    assert [b['type'] for b in parsed.output_blocks] == ['text', 'image', 'text']
    args = provider._request_arguments(ModelRequest(messages=[AgentMessage(role='user', content='画一只猫')], image_generation=True))
    assert args['tools'] == [{'type': 'image_generation', 'action': 'generate'}]
    assert args['tool_choice'] == 'required'
    assert 'image_generation 工具' in args['instructions']
    assert '思维导图' not in args['instructions']
    item.status = 'in_progress'
    with pytest.raises(ModelProviderError, match='完整图片'):
        provider._response_from_response(raw)


@pytest.mark.parametrize('streaming', [False, True])
def test_native_text_only_response_is_image_failure_with_usage_preserved(streaming, monkeypatch):
    monkeypatch.setattr('app.models.openai_responses.get_agent_settings', lambda: {})
    provider = OpenAIResponsesProvider(api_key='test-key', model='grok-4.7', base_url='https://provider.invalid/v1')
    provider._record_event = Mock()
    raw = NS(id='response-text-only', status='completed', output=[NS(type='message', content=[NS(type='output_text', text='仅有文字')])],
             usage=NS(input_tokens=2, output_tokens=3, total_tokens=5))
    class Stream:
        async def __aiter__(self):
            yield NS(type='response.output_text.delta', delta='仅有文字')
            yield NS(type='response.completed', response=raw)
        async def close(self): pass
    create = AsyncMock(return_value=Stream() if streaming else raw)
    provider._client = NS(with_options=Mock(return_value=NS(responses=NS(create=create))))
    request = ModelRequest(messages=[AgentMessage(role='user', content='画一只猫')], image_generation=True)
    async def execute():
        if streaming:
            return [event async for event in provider.stream(request)]
        return await provider.generate(request)
    with pytest.raises(ModelProviderError) as caught:
        asyncio.run(execute())
    assert caught.value.code == 'image_generation_not_executed'
    assert not caught.value.retryable
    assert create.await_count == 1
    record = provider._record_event.call_args.kwargs
    assert record['error'].code == caught.value.code
    assert record['total_tokens'] == 5 and record['response_id'] == raw.id


def test_native_stream_collects_final_item_without_base64_events():
    provider = OpenAIResponsesProvider(api_key='test-key', model='grok-4.7', base_url='https://provider.invalid/v1')
    image = NS(type='image_generation_call', id='ig_mock', status='completed', result=base64.b64encode(png()).decode())
    class Stream:
        async def __aiter__(self):
            for event in [NS(type='response.image_generation_call.generating'), NS(type='response.output_item.done', item=image),
                          NS(type='response.completed', response=NS(output=[], status='completed', usage=None))]:
                yield event
        async def close(self): pass
    create = AsyncMock(return_value=Stream())
    provider._client = NS(with_options=lambda **kwargs: NS(responses=NS(create=create)))
    async def collect(): return [event async for event in provider.stream(ModelRequest(messages=[], image_generation=True))]
    events = asyncio.run(collect())
    assert [e.type for e in events] == ['image_progress', 'completed']
    assert len(events[-1].response.images) == 1
    assert base64.b64encode(png()).decode() not in str([e.model_dump() for e in events])


def test_native_never_falls_back():
    wrong = NS(generate=AsyncMock(return_value=ModelResponse(content='wrong')))
    native = NS(generate=AsyncMock(side_effect=ModelProviderError('protocol_not_supported', '服务拒绝', True)))
    provider = AutoNegotiatingModelProvider([('openai', wrong), ('responses', native)], 'mock-image-test')
    with pytest.raises(ModelProviderError):
        asyncio.run(provider.generate(ModelRequest(messages=[], image_generation=True)))
    assert native.generate.await_count == 1 and wrong.generate.await_count == 0


def test_storage_replay_manifest_and_independent_archives(images):
    path, cid = images
    assert begin_generation('op', cid, {}, path) is None
    result = persist_images('op', response('图片说明'), 'grok-4.7', path)
    assert begin_generation('op', cid, {}, path) == result
    assert persist_images('op', response(), 'grok-4.7', path) == result
    asset = result['assets'][0]
    file, _, mime = asset_file(asset['id'], path)
    assert file.read_bytes() == png() and mime == 'image/png'
    import os
    if os.name != "nt":
        assert file.stat().st_mode & 0o777 == 0o600
    assert Image.open(BytesIO(asset_thumbnail(asset['id'], path))).size == (32, 16)
    with connect(path) as conn:
        mid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content,payload_json) VALUES (?,'assistant',?,?)",
                           (cid, result['content'], json_dump({'agent': {'status': 'done', **result}}))).lastrowid
        conn.execute('UPDATE chat_image_assets SET message_id=? WHERE id=?', (mid, asset['id']))
    manifest = message_artifacts(mid, path)
    assert [a['kind'] for a in manifest['artifacts']] == ['answer', 'image']
    mixed = save_artifact(mid, SaveArtifactIn(selector='answer', snapshot=manifest['snapshot'], filename='回答.md'), path)['source']
    single = save_artifact(mid, SaveArtifactIn(selector=f"asset:{asset['id']}", snapshot=manifest['snapshot'], filename='猫.png'), path)['source']
    archived = get_source_asset(mixed['id'], asset['id'], path)[0]
    assert archived != file and archived.read_bytes() == png()
    delete_images(cid, message_cutoff=mid, db_path=path)
    assert not file.exists() and archived.exists()
    assert get_source_file(single['id'], path)[0].read_bytes() == png()
    assert f"assets/{asset['id']}.png" in get_source_file(mixed['id'], path)[0].read_text()
    assert delete_source(mixed['id'], path) and not archived.exists()
    with pytest.raises(ValueError): asset_file(asset['id'], path)


def test_pending_no_retry_foreign_and_invalid_images(images):
    path, cid = images
    begin_generation('pending', cid, {'model_name': 'grok-4.7'}, path)
    with pytest.raises(ModelProviderError, match='阻止'): begin_generation('pending', cid, {'model_name': 'grok-4.7'}, path)
    with pytest.raises(ModelProviderError, match='版本'): begin_generation('pending', cid, {}, path)
    with pytest.raises(ModelProviderError):
        persist_images('pending', ModelResponse(images=[ModelImageOutput(item_id='ig_bad', base64_data='not-a-png')]), 'grok-4.7', path)
    with connect(path) as conn: assert conn.execute('SELECT COUNT(*) FROM chat_image_assets').fetchone()[0] == 0
    with pytest.raises(ValueError): asset_file('../elsewhere', path)


IMAGE_MODELS = [('responses', 'grok-4.7'), ('images', 'gpt-image-2')]


@pytest.fixture(params=IMAGE_MODELS, ids=['responses', 'images'])
def direct_agent(tmp_path, request):
    protocol, model = request.param
    provider = NS(
        name=protocol,
        generate=AsyncMock(side_effect=AssertionError('Chat must not call the image provider')),
        stream=Mock(side_effect=AssertionError('Chat must not stream from the image provider')),
    )
    registry = ModelProviderRegistry()
    registry.register(provider.name, provider)
    selection = {'profile_id': 'p', 'connection_id': 'c', 'profile_revision': 1,
                 'connection_revision': 1, 'model_name': model, 'model_protocol': protocol}
    with use_workspace(1, tmp_path):
        init_db()
        cid = create_conversation('历史生图')['id']
        store = AgentRunStore()
        agent = AgentRuntime(registry, ToolRegistry(), provider.name, 'local', 4, max_model_retries=3,
                             model_selection=selection, run_store=store)
        yield NS(runtime=agent, provider=provider, store=store, cid=cid,
                 selection={**selection, 'image_intent': 'direct'})
    provider.generate.assert_not_called()
    provider.stream.assert_not_called()


def _image_ledger():
    with connect() as conn:
        return (
            [dict(row) for row in conn.execute('SELECT * FROM chat_image_operations ORDER BY id')],
            [dict(row) for row in conn.execute('SELECT * FROM chat_image_assets ORDER BY id')],
        )


@pytest.mark.parametrize('receipt', ['completed', 'pending', 'missing', 'wrong-revision', 'wrong-conversation'])
def test_frozen_direct_chat_only_reads_matching_image_receipts(direct_agent, receipt):
    agent = direct_agent
    run_id = 'legacy-direct-image'
    original_prompt = '画一只猫\n\n这是历史提交的完整提示词。'
    agent.store.start_run(run_id, conversation_id=agent.cid, task_id=None,
                          user_content='画一只猫', model_selection=agent.selection)
    assert agent.store.interrupt_active_runs() == 1

    receipt_selection = dict(agent.selection)
    if receipt == 'wrong-revision':
        receipt_selection['connection_revision'] += 1
    receipt_cid = create_conversation('其他对话')['id'] if receipt == 'wrong-conversation' else agent.cid
    stored = None
    if receipt != 'missing':
        assert begin_generation(run_id, receipt_cid, receipt_selection) is None
        if receipt != 'pending':
            stored = persist_images(run_id, response('历史图片说明'), agent.selection['model_name'], prompt=original_prompt)
    before = _image_ledger()

    async def reconnect():
        return [event async for event in agent.runtime.run_stream(
            '生成替代图片', conversation_id=agent.cid, run_id=run_id, routing_content='生成替代图片',
            # Reconnection may not replace the frozen binding, even with the receipt's revision.
            model_selection={**receipt_selection, 'image_intent': 'text'},
        )]

    events = asyncio.run(reconnect())
    assert events[-1].type == 'completed'
    result = events[-1].result
    if receipt == 'completed':
        assert result.status == 'done' and result.error is None
        assert result.content == stored['content']
        assert result.assets == stored['assets']
        assert result.output_blocks == stored['output_blocks']
        assert result.image_generation_prompt == original_prompt
        assert asset_file(result.assets[0]['id'])[0].read_bytes() == png()
    else:
        code, guidance = {
            'pending': ('image_generation_uncertain', '请查看服务记录'),
            'missing': ('chat_image_confirmation_required', '确认图片建议或使用图片工作台'),
            'wrong-revision': ('image_operation_conflict', '模型配置版本不匹配'),
            'wrong-conversation': ('image_operation_conflict', '不属于当前对话'),
        }[receipt]
        assert result.status == 'failed' and result.stop_reason == code
        assert result.error.code == code and not result.error.retryable
        assert guidance in result.content
        assert not result.assets and result.image_generation_prompt is None
    assert not any(event.event and event.event.tool_name == 'image_generation' and event.event.status == 'running'
                   for event in events)
    assert _image_ledger() == before


@pytest.mark.parametrize(('receipt', 'expected'), [
    ('done', 'done'),
    ('pending', 'pending'),
    ('missing', None),
    ('missing-auto', None),
    ('wrong-stage-revision', 'conflict'),
    ('wrong-conversation', 'conflict'),
    ('invalid', 'invalid'),
])
def test_v45_unmarked_run_recovers_only_its_durable_image_receipt(tmp_path, receipt, expected):
    with use_workspace(1, tmp_path):
        init_db()
        with connect() as conn:
            # Replay the migrations from an existing v45 run without proposal storage.
            conn.execute('DROP TABLE chat_image_proposals')
            conn.execute('DELETE FROM schema_migrations WHERE version > 45')
            conn.execute("INSERT INTO schema_migrations(version, name) VALUES (45, 'image_studio_history_and_works')")
        cid = create_conversation('升级图片')['id']
        run_id = 'v45-direct-image'
        prompt = '生成一张图片：海边灯塔\n\n这是历史提交的完整提示词。'
        selection = dict(profile_id='legacy-img', connection_id='legacy-c', profile_revision=1,
                         connection_revision=1, model_name='gpt-image-2', model_protocol='images',
                         selection_reason='image_intent', credential_fingerprint='previous-fingerprint')
        if receipt in ('done', 'missing-auto'):
            selection['selection_reason'] = 'explicit_profile'
        if receipt == 'missing':
            selection.update(model_name='grok-4.7', model_protocol='responses')
        elif receipt == 'missing-auto':
            selection['model_protocol'] = 'auto'
        selection['policy_version'] = 1
        selection['stage_selections'] = {stage: dict(selection) for stage in ('classify', 'plan', 'execute')}
        store = AgentRunStore()
        store.start_run(run_id, conversation_id=cid, task_id=None, user_content=prompt, model_selection=selection)
        with connect() as conn:
            user_id = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'user',?)",
                                   (cid, prompt)).lastrowid
        store.bind_messages(run_id, user_message_id=user_id)
        receipt_selection = public_model_selection(selection)
        if receipt == 'wrong-stage-revision':
            receipt_selection['stage_selections']['execute']['connection_revision'] += 1
        stored = None
        if expected is not None:
            receipt_cid = create_conversation('其他对话')['id'] if receipt == 'wrong-conversation' else cid
            begin_generation(run_id, receipt_cid, receipt_selection)
            if receipt != 'pending':
                stored = persist_images(run_id, response('历史图片说明'), selection['model_name'], prompt=prompt)
        else:
            # A matching binding in the same conversation under a different run is ineligible.
            begin_generation('another-run', cid, receipt_selection)
            persist_images('another-run', response(), selection['model_name'], prompt='另一次请求')
        if receipt == 'invalid':
            with connect() as conn:
                conn.execute('UPDATE chat_image_operations SET result_json=? WHERE id=?', ('null', run_id))
        assert store.interrupt_active_runs() == 1
        before = _image_ledger()

        init_db()
        with connect() as conn:
            assert conn.execute('SELECT MAX(version) FROM schema_migrations').fetchone()[0] == DB_SCHEMA_VERSION
            assert conn.execute("SELECT 1 FROM sqlite_master WHERE name='chat_image_proposals'").fetchone()
        reopened_store = AgentRunStore()
        run = reopened_store.get_run(run_id)
        assert run['status'] == 'interrupted' and run['user_message_id'] == user_id
        assert run['checkpoint'] is None and run['result'] is None
        assert run['model_selection'] == selection and 'image_intent' not in run['model_selection']
        operation = read_interrupted_direct_image_operation(run, cid)
        if expected is None:
            assert operation is None
        else:
            assert operation is not None and operation.status == expected
        assert _image_ledger() == before

        registry = ModelProviderRegistry()
        lookup = Mock(side_effect=AssertionError('Recovery must not resolve a provider'))
        registry.get = lookup
        runtime = AgentRuntime(registry, ToolRegistry(), 'unconfigured', 'local', 1,
                               model_selection={'selection_reason': 'legacy_unbound'}, run_store=reopened_store)

        async def reconnect(conversation_id=cid):
            return [event async for event in runtime.run_stream(
                '替换输入', conversation_id=conversation_id, run_id=run_id, model_selection=receipt_selection,
            )]

        async def reconnect_concurrently():
            return await asyncio.gather(reconnect(), reconnect())

        if expected is None:
            with pytest.raises(ModelProviderError) as error:
                asyncio.run(reconnect())
            assert error.value.code == 'run_checkpoint_unavailable'
            assert reopened_store.get_run(run_id)['status'] == 'interrupted'
        else:
            events, replay = asyncio.run(reconnect_concurrently())
            assert events[-1].type == replay[-1].type == 'completed'
            result = events[-1].result
            assert result == replay[-1].result
            assert result.model_selection == public_model_selection(selection)
            if receipt == 'done':
                assert result.status == 'done'
                assert result.content == stored['content']
                assert result.assets == stored['assets']
                assert result.output_blocks == stored['output_blocks']
                assert result.image_generation_prompt == prompt
                assert asset_file(result.assets[0]['id'])[0].read_bytes() == png()
                other_cid = create_conversation('其他对话')['id']
                with pytest.raises(ValueError, match='run_id 已属于其他对话'):
                    asyncio.run(reconnect(other_cid))
            else:
                code = 'image_operation_conflict' if expected == 'conflict' else 'image_generation_uncertain'
                assert result.status == 'failed' and result.error.code == code and not result.error.retryable
                assert not result.assets and result.image_generation_prompt is None
        lookup.assert_not_called()
        assert _image_ledger() == before


def test_forged_fresh_direct_selection_cannot_submit_an_image(direct_agent):
    agent = direct_agent
    result = asyncio.run(agent.runtime.run(
        '生成一张小猫玩小鱼玩具图', conversation_id=agent.cid, run_id='forged-fresh-image',
        model_selection={**agent.selection, 'capability_status': 'supported', 'image_confirmed': True},
    ))
    assert result.status == 'failed' and not result.assets
    assert result.error.code == 'chat_image_confirmation_required' and not result.error.retryable
    assert '确认图片建议或使用图片工作台' in result.content
    assert _image_ledger() == ([], [])


def test_image_api_private_archive_and_account_isolation(tmp_path, monkeypatch):
    from app import db
    from app.main import app
    from app.chat.service import save_chat_message
    from api_client import create_authenticated_client, register_authenticated_client
    monkeypatch.setattr(db, 'DB_PATH', tmp_path / 'api.db')
    init_db()
    owner = create_authenticated_client(app)
    other = register_authenticated_client(app, 'image-other@example.com')
    try:
        with use_workspace(1):
            cid = create_conversation('生图 API')['id']
            user = save_chat_message('user', '画一只猫', {}, conversation_id=cid)
            with connect() as conn:
                tid = conn.execute('INSERT INTO conversation_tasks(conversation_id,title) VALUES (?,?)', (cid, '生图')).lastrowid
            begin_generation('api-op', cid, {})
            result = persist_images('api-op', response(), 'grok-4.7')
            saved = save_stream_result(cid, tid, user, AgentRunResult(**result, provider='responses', platform='local', rounds=1))
            mid = saved['assistant_message']['id']; asset = result['assets'][0]
        original_url = f"/chat-assets/{asset['id']}/file"
        thumbnail_url = f"/chat-assets/{asset['id']}/thumbnail"
        assert owner.get(original_url).content == png()
        assert owner.get(thumbnail_url).headers['content-type'] == 'image/webp'
        assert owner.get(thumbnail_url).headers['cache-control'] == 'no-store'
        assert other.get(original_url).status_code == 404
        assert other.get(thumbnail_url).status_code == 404
        manifest = owner.get(f'/chat/messages/{mid}/artifacts').json()
        assert not manifest['artifacts'][0]['can_index']
        request = {'selector': 'answer', 'snapshot': manifest['snapshot'], 'filename': '回答.md'}
        archived = owner.post(f'/chat/messages/{mid}/save-to-library', json=request)
        assert archived.status_code == 200
        source = archived.json()['source']; sid = source['id']
        assert source['content'] == '' and source['text_parse_status'] == 'not_required'
        url = f"/library/sources/{sid}/assets/{asset['id']}/file"
        assert other.get(url).status_code == 404
        assert owner.patch(f'/library/sources/{sid}', json={'enabled': True}).status_code == 422
        assert owner.delete(f"/chat/messages/{user['id']}/tail", params={'conversation_id': cid}).status_code == 200
        assert owner.get(original_url).status_code == 404
        assert owner.get(url).content == png()
        assert owner.get(f"/library/sources/{sid}/assets/not-owned/file").status_code == 404
        token = owner.headers.pop('Authorization')
        assert owner.get(original_url).status_code == 401 and owner.get(url).status_code == 401
        owner.headers['Authorization'] = token
    finally:
        owner.close(); other.close()


def test_symlink_and_foreign_message_refs_are_rejected(images, tmp_path):
    path, cid = images
    begin_generation('symlink-op', cid, {}, path)
    saved = persist_images('symlink-op', response(), 'grok-4.7', path)
    aid = saved['assets'][0]['id']
    file = asset_file(aid, path)[0]
    outside = tmp_path / 'outside.png'; outside.write_bytes(png())
    file.unlink()
    try:
        file.symlink_to(outside)
    except OSError as exc:
        if getattr(exc, "winerror", None) == 1314:
            pytest.skip("Windows account lacks symlink privilege; other ownership and ACL tests still run")
        raise
    with pytest.raises(ValueError, match='路径'): asset_file(aid, path)
    with connect(path) as conn:
        mid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content,payload_json) VALUES (?,'assistant','',?)", (cid, json_dump({'agent': {'status': 'done', **saved}}))).lastrowid
    with pytest.raises(ValueError, match='当前消息'): message_artifacts(mid, path)


def test_upgrade_28_creates_assets_without_changing_history(images):
    path, cid = images
    with connect(path) as conn:
        conn.execute('DELETE FROM schema_migrations WHERE version>=29')
        conn.execute("INSERT INTO schema_migrations(version,name) VALUES (28,'old')")
        conn.execute('DROP TABLE chat_image_assets'); conn.execute('DROP TABLE chat_image_operations')
        mid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'assistant','旧回答')", (cid,)).lastrowid
    init_db(path)
    with connect(path) as conn:
        assert conn.execute('SELECT MAX(version) FROM schema_migrations').fetchone()[0] == DB_SCHEMA_VERSION
        assert conn.execute('SELECT content FROM chat_messages WHERE id=?', (mid,)).fetchone()[0] == '旧回答'
        assert conn.execute('SELECT COUNT(*) FROM chat_image_assets').fetchone()[0] == 0


def test_direct_receipt_stream_replay_and_message_save_are_idempotent(direct_agent):
    from app.chat.service import save_chat_message

    agent = direct_agent
    cid = agent.cid
    user = save_chat_message('user', '画一只猫', {}, conversation_id=cid)
    with connect() as conn:
        tid = conn.execute('INSERT INTO conversation_tasks(conversation_id,title) VALUES (?,?)', (cid, '生图')).lastrowid
    run_id = 'replay-image'
    prompt = '画一只猫\n\n历史提交的原始提示词。'
    agent.store.start_run(run_id, conversation_id=cid, task_id=tid,
                          user_content=user['content'], model_selection=agent.selection)
    assert begin_generation(run_id, cid, agent.selection) is None
    stored = persist_images(run_id, response(), agent.selection['model_name'], prompt=prompt)
    assert agent.store.interrupt_active_runs() == 1

    async def collect():
        return [event async for event in agent.runtime.run_stream(
            '新的重连内容', conversation_id=cid, task_id=tid, run_id=run_id,
        )]

    first = asyncio.run(collect())
    assert first[-1].type == 'completed'
    result = first[-1].result
    assert result.status == 'done' and result.content == '' and result.assets == stored['assets']
    assert result.output_blocks == stored['output_blocks']
    assert result.image_generation_prompt == prompt
    saved = save_stream_result(cid, tid, user, result)

    replay = asyncio.run(collect())
    assert replay[-1].type == 'completed' and replay[-1].result == result
    again = save_stream_result(cid, tid, user, replay[-1].result)
    assert saved['assistant_message']['id'] == again['assistant_message']['id']
    assert saved['assistant_message']['payload']['agent']['image_generation_prompt'] == prompt
    with connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM chat_messages WHERE conversation_id=? AND role='assistant'", (cid,)).fetchone()[0] == 1
        assert conn.execute('SELECT COUNT(*) FROM chat_image_operations').fetchone()[0] == 1
        assert conn.execute('SELECT COUNT(*) FROM chat_image_assets').fetchone()[0] == 1


def test_legacy_image_prompt_uses_its_own_completed_run_not_visible_repeat_or_other_conversations(images):
    path, cid = images
    other_cid = create_conversation('其他图片', path)['id']
    begin_generation('legacy-prompt', cid, {}, path)
    stored = persist_images('legacy-prompt', response(), 'gpt-image-2', path)
    prompt = '生成一张图片，沿用以下画面要求：\n\n小猫玩小鱼玩具，不要文字。'
    with connect(path) as conn:
        uid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'user','再生成一张')", (cid,)).lastrowid
        aid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'assistant','')", (cid,)).lastrowid
        conn.execute("UPDATE chat_image_assets SET message_id=? WHERE operation_id='legacy-prompt'", (aid,))
        conn.execute("INSERT INTO agent_execution_runs(run_id,conversation_id,user_message_id,assistant_message_id,user_content,status) "
                     "VALUES ('legacy-run',?,?,?,?,'completed')", (cid, uid, aid, prompt))
    def messages():
        return [{'id': aid, 'payload': {'agent': {'assets': stored['assets']}}}]
    assert with_generation_prompts(messages(), cid, path)[0]['payload']['agent']['image_generation_prompt'] == prompt
    assert 'image_generation_prompt' not in with_generation_prompts(messages(), other_cid, path)[0]['payload']['agent']
    saved_prompt = messages()
    saved_prompt[0]['payload']['agent']['image_generation_prompt'] = '原始已保存提示词'
    assert with_generation_prompts(saved_prompt, cid, path)[0]['payload']['agent']['image_generation_prompt'] == '原始已保存提示词'
    with connect(path) as conn:
        conn.execute("DELETE FROM agent_execution_runs WHERE run_id='legacy-run'")
    assert 'image_generation_prompt' not in with_generation_prompts(messages(), cid, path)[0]['payload']['agent']


def test_image_operation_replay_retains_the_original_prompt(images):
    path, cid = images
    begin_generation('prompt-once', cid, {}, path)
    first = persist_images('prompt-once', response(), 'gpt-image-2', path, prompt='画一只猫')
    replay = persist_images('prompt-once', response(), 'gpt-image-2', path, prompt='画一只狗')
    assert replay['image_generation_prompt'] == first['image_generation_prompt'] == '画一只猫'


def test_storage_failure_rolls_back_and_keeps_attempt_blocked(images, monkeypatch):
    path, cid = images
    begin_generation('disk-failure', cid, {}, path)
    monkeypatch.setattr('os.open', lambda *args, **kwargs: (_ for _ in ()).throw(OSError('disk unavailable')))
    with pytest.raises(ModelProviderError, match='不会自动重新生成'):
        persist_images('disk-failure', response(), 'grok-4.7', path)
    with connect(path) as conn:
        assert conn.execute('SELECT COUNT(*) FROM chat_image_assets').fetchone()[0] == 0
        assert conn.execute('SELECT status FROM chat_image_operations WHERE id=?', ('disk-failure',)).fetchone()[0] == 'started'
    with pytest.raises(ModelProviderError, match='阻止'):
        begin_generation('disk-failure', cid, {}, path)


@pytest.mark.parametrize(('kernel', 'route_kind', 'has_receipt', 'expected'), [
    ('tuantuan', '', False, 'run_checkpoint_unavailable'),
    ('tuantuan', '', True, 'image_operation_conflict'),
    ('dsh', '', True, None),
    ('tuantuan', 'chat', True, None),
])
def test_v49_purpose_image_recovery_requires_matching_frozen_binding(tmp_path, kernel, route_kind, has_receipt, expected):
    with use_workspace(1, tmp_path):
        init_db()
        with connect() as conn:
            conn.execute('DROP TABLE chat_image_proposals')
            conn.execute('DELETE FROM schema_migrations WHERE version > 49')
            conn.execute("INSERT INTO schema_migrations(version, name) VALUES (49, 'legacy')")
        cid = create_conversation('历史图片默认模型')['id']
        run_id = 'old-purpose-image'
        prompt = '生成一张图片：海边灯塔'
        text_binding = dict(profile_id='text', connection_id='chat', profile_revision=1,
                            connection_revision=1, model_name='gpt-5', model_protocol='responses')
        store = AgentRunStore()
        store.start_run(run_id, conversation_id=cid, task_id=None, user_content=prompt,
                        model_selection=text_binding, kernel=kernel, route_kind=route_kind)
        if has_receipt:
            image_binding = dict(profile_id='image', connection_id='studio', profile_revision=1,
                                 connection_revision=1, model_name='gpt-image-2', model_protocol='images')
            begin_generation(run_id, cid, image_binding)
            persist_images(run_id, response(), image_binding['model_name'], prompt=prompt)
        assert store.interrupt_active_runs() == 1
        init_db()
        before = _image_ledger()
        run = store.get_run(run_id)
        assert legacy_image_checkpoint_missing(run) == (expected is not None)
        operation = read_interrupted_direct_image_operation(run, cid)
        if expected == 'image_operation_conflict':
            assert operation is not None and operation.status == 'conflict'
        else:
            assert operation is None
        if expected is not None:
            registry = ModelProviderRegistry()
            lookup = Mock(side_effect=AssertionError('Recovery must not resolve a provider'))
            registry.get = lookup
            runtime = AgentRuntime(registry, ToolRegistry(), 'unconfigured', 'local', 1, run_store=store)

            async def reconnect():
                return [event async for event in runtime.run_stream(prompt, conversation_id=cid, run_id=run_id)]

            if has_receipt:
                result = asyncio.run(reconnect())[-1].result
                assert result.status == 'failed' and result.error.code == expected
                assert not result.assets and not result.error.retryable
            else:
                with pytest.raises(ModelProviderError) as error:
                    asyncio.run(reconnect())
                assert error.value.code == expected
                assert store.get_run(run_id)['status'] == 'interrupted'
            lookup.assert_not_called()
        assert _image_ledger() == before
