import asyncio
import json
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.agent import image_design_skill
from app.chat import studio_generate as studio
from app.db import connect, init_db
from app.models import ModelProviderError
from app.workspace import use_workspace
from test_chat_image_generation import response


def test_image_design_skill_preserves_exact_request_and_loads_bundled_guidance():
    prompt = '生成一张会员活动 Banner。\n紫色与奶白，3:1，主体在右，左侧 40% 留白。不要任何文字。'
    submitted = image_design_skill.image_design_prompt(prompt)
    assert submitted.startswith(prompt + '\n\n')
    assert 'image-design · v1' in submitted
    assert '用户需求优先' in submitted
    assert '不擅自固定左右位置或留白百分比' in submitted
    assert '## 图片设计规范' in submitted
    assert 'name: image-design' not in submitted  # Metadata is not image content.


@pytest.mark.parametrize('definition', ['', 'not a skill', '---\nname: wrong\nversion: 1\n---\nguidance',
                                         '---\nname: image-design\nversion: invalid\n---\nguidance'])
def test_invalid_skill_fails_locally(tmp_path, monkeypatch, definition):
    path = tmp_path / 'SKILL.md'
    path.write_text(definition, encoding='utf-8')
    monkeypatch.setattr(image_design_skill, 'IMAGE_DESIGN_SKILL_PATH', path)
    with pytest.raises(ModelProviderError) as error:
        image_design_skill.image_design_prompt('画一只猫')
    assert error.value.code == 'image_design_skill_unavailable'


@pytest.fixture
def studio_provider(monkeypatch):
    class Adapter:
        name = 'test'
        generate = AsyncMock(return_value=response())

        def size_for_wire(self, action, size):
            return None

        @asynccontextmanager
        async def open(self, connection):
            yield self

    adapter = Adapter()
    monkeypatch.setattr(studio, 'connection_image_adapter', lambda _: adapter)
    return adapter


def test_missing_skill_does_not_start_an_image_operation(tmp_path, monkeypatch, studio_provider):
    monkeypatch.setattr(image_design_skill, 'IMAGE_DESIGN_SKILL_PATH', tmp_path / 'missing.md')
    monkeypatch.setattr(studio, 'bind_image_selection', lambda *a, **k: {'profile_id': 'image', 'model_name': 'gpt-image-2'})

    async def submit():
        task_id = await studio.submit(studio.GenerateIn(request_id=uuid4(), prompt='画一只猫'))
        await studio._live_generation(studio.resolve_db_path())[2]
        return task_id

    with use_workspace(1, tmp_path):
        init_db()
        task_id = asyncio.run(submit())
        studio_provider.generate.assert_not_awaited()
        with connect() as conn:
            assert conn.execute('SELECT status FROM image_studio_tasks WHERE id=?', (task_id,)).fetchone()[0] == 'failed'
            assert conn.execute('SELECT COUNT(*) FROM chat_image_operations').fetchone()[0] == 0


@pytest.mark.parametrize('model', ['gpt-image-2', 'grok-4.7'])
def test_image_studio_uses_design_guidance_and_keeps_original_prompt_on_replay(tmp_path, monkeypatch, studio_provider, model):
    monkeypatch.setattr(studio, 'bind_image_selection', lambda *a, **k: {'profile_id': 'image', 'model_name': model})
    prompt = '生成一张会员 Banner，紫色与奶白，3:1，主体在右侧，左侧 40% 留白，不要文字。'
    request = studio.GenerateIn(request_id=uuid4(), prompt=prompt)

    async def submit_and_replay():
        task_id = await studio.submit(request)
        await studio._live_generation(studio.resolve_db_path())[2]
        submitted = studio_provider.generate.call_args.args[0].messages[0].content
        assert submitted.startswith(prompt + '\n\n') and 'image-design · v1' in submitted
        changed_skill = tmp_path / 'SKILL.md'
        changed_skill.write_text('---\nname: image-design\nversion: 2\n---\n新的设计规范', encoding='utf-8')
        monkeypatch.setattr(image_design_skill, 'IMAGE_DESIGN_SKILL_PATH', changed_skill)
        assert await studio.submit(request) == task_id
        with connect() as conn:
            row = conn.execute('SELECT result_json FROM chat_image_operations WHERE id=?', (task_id,)).fetchone()
            receipt = json.loads(row[0])
        assert receipt['image_generation_prompt'] == submitted
        studio_provider.generate.assert_awaited_once()

    with use_workspace(1, tmp_path):
        init_db()
        asyncio.run(submit_and_replay())
