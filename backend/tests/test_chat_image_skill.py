import base64
import json
from io import BytesIO
from unittest.mock import AsyncMock

import pytest
from PIL import Image

from app import db
from app.agent import image_review
from app.chat import studio_generate
from app.chat.conversations import create_conversation
from app.chat.image_skill import prepare_image_skill
from app.domain import ModelResponse
from app.domain.agent import ModelImageOutput
from app.main import app
from app.models.openai_images import OpenAIImagesProvider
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
        response = _run(client, conversation, 'image-skill-demo', '画一张夏日海报')
        assert response.status_code == 200, response.text
        assert '成品已就绪' in response.text and '正在检查主体' in response.text
        assert outcome in response.text and 'RUN_FINISHED' in response.text
        replay = _run(client, conversation, 'image-skill-demo', '画一张夏日海报')
        assert replay.status_code == 200 and outcome in replay.text
    generate.assert_awaited_once()
    check.assert_awaited_once()
    with db.connect() as conn:
        rows = conn.execute('SELECT id,role,payload_json FROM chat_messages WHERE conversation_id=? ORDER BY id', (conversation,)).fetchall()
        assert [row['role'] for row in rows] == ['user', 'assistant']
        assert json.loads(rows[1]['payload_json'])['agent']['assets'][0]['id']
        assert conn.execute('SELECT message_id FROM chat_image_assets').fetchone()[0] == rows[1]['id']
