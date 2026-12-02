import asyncio
import base64
import hashlib
import json
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from PIL import Image

from app import db
from app.attachments import service as files
from app.chat import chat_image_edit as edit, execution
from app.chat.conversations import create_conversation
from app.domain import ModelResponse
from app.domain.agent import ModelImageOutput
from app.main import app
from app.models.openai_images import OpenAIImagesProvider
from app.chat.image_assets import begin_generation, persist_images
from api_client import create_authenticated_client


@pytest.mark.parametrize('text', ['把背景换成蓝色', '请把它改成水彩风格', '调整这张图片的亮度', '去掉照片里的水印', 'Please replace the background with mountains',
                                  '能帮我把背景换成星空吗？', '可以帮我把背景换成星空', '让这张图更明亮一些', '把这张图改得更有电影感'])
def test_edit_commands(text):
    assert edit.explicit_image_edit(text)


@pytest.mark.parametrize('text', ['这是什么图', '怎么把背景换成蓝色？', '不要把背景换成蓝色', '如果把背景换成蓝色会怎样', '“把背景换成蓝色”', '解释把背景换成蓝色的含义', '把背景换成蓝色，等我确认后再开始', '再画一张', '把背景换成蓝色，只要提示词',
                                  '把背景换成蓝色，明天再编辑', '把背景换成蓝色，晚点再改', '能把背景换成蓝色吗？', '怎么让这张图更明亮？'])
def test_other_intents(text):
    assert not edit.explicit_image_edit(text)


@pytest.fixture
def source(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'DB_PATH', tmp_path / 'test.db')
    db.init_db(db.DB_PATH)
    conversation = create_conversation('原图')['id']
    store = files.AttachmentStore(local_root=tmp_path / 'test-objects')
    monkeypatch.setattr(files, 'get_attachment_store', lambda: store)
    image = BytesIO()
    Image.new('RGB', (2, 2), 'red').save(image, format='PNG')
    data = image.getvalue()
    attachment = files.create_attachment(conversation, 'image', 'source.png', data, store=store)
    files.parse_attachment(attachment['id'], store=store)
    settings = SimpleNamespace(attachment_vision_enabled=True)
    monkeypatch.setattr(files, 'get_settings', lambda: settings)
    monkeypatch.setattr(edit, 'get_settings', lambda: settings)
    return conversation, attachment['id'], data, settings


@pytest.fixture
def editor(monkeypatch):
    connection = {'api_key': 'fixture', 'model_name': 'gpt-image-1', 'model_protocol': 'images', 'model_base_url': 'https://model.invalid/v1'}
    resolve = Mock(return_value=connection)
    monkeypatch.setattr(edit, 'resolve_purpose_connection', resolve)
    result = BytesIO()
    Image.new('RGB', (2, 2), 'blue').save(result, format='PNG')
    output = ModelImageOutput(item_id='edited', base64_data=base64.b64encode(result.getvalue()).decode())
    call = AsyncMock(return_value=ModelResponse(images=[output]))

    monkeypatch.setattr(OpenAIImagesProvider, 'edit_image', call)
    return resolve, call


def test_ag_ui_edits_only_the_server_attachment_in_the_same_reply(source, editor, monkeypatch):
    conversation, attachment, original, _ = source
    resolve, call = editor
    monkeypatch.setattr(execution, 'get_agent_runtime', Mock(side_effect=AssertionError('不应调用文本模型')))
    with create_authenticated_client(app) as client:
        response = client.post('/ag-ui', json={
            'threadId': str(conversation), 'runId': 'edit-upload', 'state': {}, 'tools': [], 'context': [],
            'messages': [{'id': 'input', 'role': 'user', 'content': '把背景换成蓝色'}],
            'forwardedProps': {'attachmentIds': [attachment], 'visionAttachmentIds': [attachment],
                               'image_edit_source': {'id': 'fake', 'kind': 'generated'}},
        })
        assert response.status_code == 200 and 'RUN_FINISHED' in response.text, response.text
    resolve.assert_called_once_with('image', action='image_edit')
    call.assert_awaited_once()
    assert call.await_args.args[1:] == ('把背景换成蓝色',) and not call.await_args.kwargs
    with Image.open(BytesIO(call.await_args.args[0])) as sent, Image.open(BytesIO(original)) as uploaded:
        assert sent.format == 'PNG' and sent.size == uploaded.size
        assert sent.convert('RGB').tobytes() == uploaded.tobytes()
    assert files.get_attachment_download(attachment)[0].read_bytes() == original
    with db.connect() as conn:
        user, assistant = conn.execute('SELECT id,role,payload_json AS payload FROM chat_messages WHERE conversation_id=? ORDER BY id', (conversation,)).fetchall()
        assert json.loads(user['payload'])['image_edit_source'] == {
            'id': attachment, 'kind': 'attachment', 'sha256': hashlib.sha256(original).hexdigest(),
        }
        assert conn.execute('SELECT message_id FROM chat_image_assets').fetchone()[0] == assistant['id']
        assert conn.execute('SELECT status FROM image_studio_tasks').fetchone()[0] == 'done'
    execution.get_agent_runtime.assert_not_called()


@pytest.mark.parametrize('boundary', ['other_conversation', 'sha', 'bytes', 'off', 'unconsented', 'missing', 'cos_error', 'cos_bytes'])
def test_render_rechecks_source_before_binding(source, editor, monkeypatch, boundary):
    conversation, attachment, original, settings = source
    resolve, call = editor
    if boundary != 'unconsented':
        files.prepare_attachment_vision_url(attachment)
    saved = {'id': attachment, 'kind': 'attachment', 'sha256': hashlib.sha256(original).hexdigest()}
    if boundary == 'other_conversation':
        conversation += 100
    if boundary == 'sha':
        saved['sha256'] = 'wrong'
    if boundary in {'bytes', 'cos_bytes'}:
        monkeypatch.setattr(edit, 'get_attachment_download', lambda _: (original if boundary == 'cos_bytes' else b'changed', '', ''))
    if boundary == 'cos_error':
        monkeypatch.setattr(edit, 'get_attachment_download', Mock(side_effect=RuntimeError('COS 附件存储暂不可用')))
    if boundary == 'off':
        settings.attachment_vision_enabled = False
    if boundary == 'missing':
        files.get_attachment_download(attachment)[0].unlink()
    if boundary == 'cos_bytes':
        _, render = edit.prepare_chat_edit(saved, conversation, 'operation', '修改图片')
        asyncio.run(render())
        call.assert_awaited_once()
        return
    with pytest.raises(ValueError):
        edit.prepare_chat_edit(saved, conversation, 'operation', '修改图片')
    resolve.assert_not_called()
    call.assert_not_awaited()


@pytest.mark.parametrize('cross_boundary', [False, True])
def test_generated_asset_source_binding_and_pixels(source, editor, monkeypatch, cross_boundary):
    conversation, _, original, _ = source
    resolve, call = editor
    connection_id = 'new' if cross_boundary else 'source'
    profile = {'id': 'profile', 'revision': 1, 'connection_id': connection_id, 'model_name': 'gpt-image-1'}
    service = {'id': connection_id, 'revision': 1, 'name': '图片服务', 'effective_base_url': 'https://model.invalid/v1',
               'protocol': 'images', 'api_key_configured': True}
    monkeypatch.setattr('app.agent.image_selection.selection_catalog', lambda: {
        'strict_capabilities': False, 'connections': [service], 'profiles': [profile],
    })
    begin_generation('original', conversation, {'profile_id': 'profile', 'connection_id': 'source', 'connection_revision': 1})
    output = ModelImageOutput(item_id='original', base64_data=base64.b64encode(original).decode())
    asset = persist_images('original', ModelResponse(images=[output]), 'gpt-image-1')['assets'][0]
    with db.connect() as conn:
        mid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'assistant','')", (conversation,)).lastrowid
        conn.execute('UPDATE chat_image_assets SET message_id=? WHERE id=?', (mid, asset['id']))
    selected, _ = edit.chat_edit_source(conversation, [])
    if cross_boundary:
        with pytest.raises(ValueError, match='确认目标模型服务'):
            edit.prepare_chat_edit(selected, conversation, 'edit', '换背景')
        resolve.assert_not_called()
        call.assert_not_awaited()
        return
    _, render = edit.prepare_chat_edit(selected, conversation, 'edit', '换背景')
    asyncio.run(render())
    resolve.assert_called_once_with('image', profile_id='profile', action='image_edit')
    with Image.open(BytesIO(call.await_args.args[0])) as sent, Image.open(BytesIO(original)) as uploaded:
        assert sent.size == uploaded.size and sent.convert('RGB').tobytes() == uploaded.tobytes()


def test_multi_image_and_latest_successful_message(source):
    conversation, attachment, _, _ = source
    images = [{'kind': 'image', 'id': attachment}, {'kind': 'image', 'id': 'second'}]
    assert '多张' in edit.chat_edit_source(conversation, images)[1]
    with db.connect() as conn:
        for index, status in enumerate(('done', 'done', 'started')):
            mid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'assistant','')", (conversation,)).lastrowid
            conn.execute('INSERT INTO chat_image_operations(id,conversation_id,status) VALUES (?,?,?)', (str(index), conversation, status))
            conn.execute('INSERT INTO chat_image_assets(id,operation_id,conversation_id,message_id,provider_item_id,stored_path,metadata_json) VALUES (?,?,?,?,?,?,?)',
                         (str(index), str(index), conversation, mid, 'output', 'generated.png', '{"sha256":"recorded"}'))
    assert edit.chat_edit_source(conversation, [])[0] == {'kind': 'generated', 'id': '1', 'sha256': 'recorded'}
    # 指向更早图片时不能默认最近一张，必须让用户重新指定。
    source_choice, notice = edit.chat_edit_source(conversation, [], '把第一张图片的背景换成蓝色')
    assert source_choice is None and '哪一张' in notice
    with db.connect() as conn:
        conn.execute('UPDATE conversations SET context_cutoff_message_id=? WHERE id=?', (mid, conversation))
    assert edit.chat_edit_source(conversation, [])[0] is None
