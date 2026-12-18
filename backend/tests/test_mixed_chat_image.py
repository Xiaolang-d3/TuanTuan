import asyncio
import base64
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from PIL import Image

from app.agent import bootstrap
from app.agent.run_store import AgentRunStore
from app.agent.runtime import AgentRuntime
from app.chat.conversations import create_conversation
from app.chat.image_assets import begin_generation, classify_image_request, persist_images
from app.db import connect, init_db
from app.domain import AgentRunResult, ModelResponse, ToolEvent
from app.domain.agent import ModelImageOutput
from app.models import ModelProviderError, ModelProviderRegistry
from app.observability.model_context import current_model_call
from app.tools import ToolRegistry
from app.workspace import use_workspace


TEXT_CLAUSE = "写三句宣传文案"
IMAGE_CLAUSE = "生成一张猫咪海报"
TEXT_FIRST = f"{TEXT_CLAUSE}，再{IMAGE_CLAUSE}。"
IMAGE_FIRST = f"{IMAGE_CLAUSE}，再{TEXT_CLAUSE}。"
TEXT_RESULT = "欢迎光临。快来看看。一起玩吧。"
IMAGE_CAPTION = "猫咪海报已完成。"
SAVED_IMAGE_PROMPT = f"{IMAGE_CLAUSE}\n\n历史提交的图片设计要求。"
RUN_ID = "mixed-turn"
IMAGE_MODELS = [pytest.param(("images", "gpt-image-2"), id="images"),
                pytest.param(("responses", "grok-4.7"), id="responses")]


def _selection(profile_id, model_name, protocol):
    return {
        "profile_id": profile_id,
        "profile_revision": 1,
        "connection_id": f"{profile_id}-connection",
        "connection_revision": 1,
        "model_name": model_name,
        "model_protocol": protocol,
    }


def _runtime(provider, selection, store):
    models = ModelProviderRegistry()
    models.register(provider.name, provider)
    return AgentRuntime(
        models, ToolRegistry(), provider.name, "local", 4,
        max_model_retries=3, run_store=store, model_selection=selection,
    )


def _image_response():
    out = BytesIO()
    Image.new("RGB", (2, 3), "blue").save(out, "PNG")
    return ModelResponse(
        content=IMAGE_CAPTION,
        images=[ModelImageOutput(item_id="image-1", base64_data=base64.b64encode(out.getvalue()).decode("ascii"))],
        output_blocks=[{"type": "image", "index": 0}, {"type": "text", "text": IMAGE_CAPTION}],
    )


async def _generate_text(request):
    assert not request.image_generation, "The text provider must not receive an image request either"
    if current_model_call()["stage"] == "classify":
        if request.messages[0].role == "system":
            return ModelResponse(content='{"complete":true}')
        return ModelResponse(content='{"kind":"content_creation","sources":[],"needs_planning":false,"expects_draft":true}')
    return ModelResponse(content=TEXT_RESULT)


@pytest.fixture
def mixed_agent(tmp_path, monkeypatch, request):
    protocol, model_name = getattr(request, "param", ("images", "gpt-image-2"))
    text_selection = _selection("text", "fake-chat-model", "openai")
    image_selection = _selection("image", model_name, protocol)
    selection = {**text_selection, "image_intent": "mixed", "image_selection": image_selection}
    text_model = SimpleNamespace(name="text", generate=AsyncMock(side_effect=_generate_text))
    image_model = SimpleNamespace(
        name="image",
        generate=AsyncMock(side_effect=AssertionError("Chat must not call the image provider")),
        stream=Mock(side_effect=AssertionError("Chat must not stream from the image provider")),
    )
    with use_workspace(1, tmp_path):
        init_db()
        conversation_id = create_conversation("混合生图测试")["id"]
        store = AgentRunStore()
        image_factory = Mock(return_value=_runtime(image_model, image_selection, store))
        monkeypatch.setattr(bootstrap, "get_agent_runtime", image_factory)
        yield SimpleNamespace(
            runtime=_runtime(text_model, text_selection, store), store=store, conversation_id=conversation_id,
            text_model=text_model, selection=selection, image_selection=image_selection, text_selection=text_selection,
        )
    image_factory.assert_not_called()
    image_model.generate.assert_not_called()
    image_model.stream.assert_not_called()


async def _stream(agent, prompt=TEXT_FIRST, *, expected_terminal="completed", **kwargs):
    events = [event async for event in agent.runtime.run_stream(
        prompt, conversation_id=agent.conversation_id, run_id=RUN_ID,
        model_selection=kwargs.pop("model_selection", agent.selection), **kwargs,
    )]
    assert events[-1].type == expected_terminal, events[-1].result
    return events[-1].result, events


def _image_ledger():
    with connect() as conn:
        return (
            [dict(row) for row in conn.execute("SELECT * FROM chat_image_operations ORDER BY id")],
            [dict(row) for row in conn.execute("SELECT * FROM chat_image_assets ORDER BY id")],
        )


@pytest.mark.parametrize("prompt", [
    "生成一张猫咪海报，但先不要生成，等我确认。",
    "生成一张猫咪海报，大概要多少钱？",
    "Write a slogan and create a cat poster, but wait for approval before generating.",
    "Create a poster. Do not spend any money.",
    "生成一张活动海报，但不要花钱。",
    "生成一张咖啡节海报，生成前先征得我的同意。",
    "生成一张海报，先问我，我同意后才可以做。",
    "生成一张海报，但不要立刻按你自己的理解出图，先问我。",
    "生成一张海报，先把报价发我，我同意再做。",
    "生成一张海报，但如果需要扣费，就不要做。",
    "生成一张海报，如果要付钱就算了。",
    "生成一张海报，等我说可以再开始。",
    "Create a cat poster, but get my approval first.",
    "Create a cat poster; ask me before generating it.",
    "Create a cat poster, but skip it if there is a fee.",
    "Create a cat poster, but do not start until I tell you to.",
    "先写三句文案，海报等我确认再画。",
    "Write three slogans and create a cat poster, but ask me for approval before generating.",
    "生成一张猫咪海报，正式出图之前先给我看一版构图草案。",
    "生成一张咖啡节海报，但别直接画出来，先讲讲你准备怎么画。",
    "生成一张咖啡节海报，先拿个构图草案给我看看，通过了再动手。",
    "生成一张咖啡节海报，我说可以了你才开始。",
    "生成一张咖啡节海报，收到我的许可才可以开始。",
    "生成一张咖啡节海报，先只用文字讲讲设计思路。",
    "生成一张海报，明天上午十点再画。",
    "生成一张咖啡节海报，不要画出来，只要告诉我你会怎么画。",
    "Create a cat poster, but I want to see the concept before you make it.",
    "Create a cat poster, but do not render it until I say go.",
    "Create a cat poster, but approval is required before any image is produced.",
    "Create a cat poster, schedule the generation for next Monday.",
    "写三句宣传文案，再生成一张咖啡节海报，先给我看一版构图草案。",
    "好的",
])
def test_deferred_or_price_request_does_not_start_an_image_operation(mixed_agent, prompt):
    intent = classify_image_request(prompt)
    assert intent == "text"
    selection = {**mixed_agent.selection, "image_intent": intent}
    result, _ = asyncio.run(_stream(mixed_agent, prompt, model_selection=selection))
    assert result.status == "done" and result.content == TEXT_RESULT
    assert not result.assets and _image_ledger() == ([], [])
    requests = [call.args[0] for call in mixed_agent.text_model.generate.await_args_list]
    assert requests and all(not request.image_generation for request in requests)
    assert any(message.role == "user" and message.content == prompt for request in requests for message in request.messages)


@pytest.mark.parametrize("interrupted", [False, True], ids=["new", "interrupted-chat"])
def test_unmarked_chat_does_not_gain_image_authorization_from_its_prompt(mixed_agent, interrupted):
    agent = mixed_agent
    if interrupted:
        agent.store.start_run(RUN_ID, conversation_id=agent.conversation_id, task_id=None,
                              user_content=IMAGE_CLAUSE, model_selection=agent.text_selection, route_kind="chat")
        assert agent.store.interrupt_active_runs() == 1
    # For an interrupted run, a reconnect claiming a new mixed route cannot replace the frozen selection.
    selection = agent.selection if interrupted else agent.text_selection
    result, _ = asyncio.run(_stream(agent, IMAGE_CLAUSE, model_selection=selection))
    assert result.status == "done" and result.content == TEXT_RESULT and not result.assets
    assert _image_ledger() == ([], [])
    requests = [call.args[0] for call in agent.text_model.generate.await_args_list]
    assert requests and all(not request.image_generation for request in requests)


def test_interrupted_mixed_run_rejects_a_damaged_checkpoint(mixed_agent):
    agent = mixed_agent
    agent.store.start_run(RUN_ID, conversation_id=agent.conversation_id, task_id=None,
                          user_content=TEXT_FIRST, model_selection=agent.selection)
    with connect() as conn:
        conn.execute("UPDATE agent_execution_runs SET checkpoint_json = ? WHERE run_id = ?",
                     ("{broken", RUN_ID))
    assert agent.store.interrupt_active_runs() == 1

    result, _ = asyncio.run(_stream(agent))

    assert result.status == "failed"
    assert result.error and result.error.code == "mixed_image_checkpoint_unavailable" and not result.error.retryable
    assert _image_ledger() == ([], [])
    agent.text_model.generate.assert_not_called()


def _assert_partial_result(result, text_blocks, code, guidance):
    assert result.status == "failed" and result.stop_reason == code
    assert result.error and result.error.code == code and not result.error.retryable
    assert guidance in result.error.message
    note = f"图片部分：{result.error.message}"
    assert result.content == f"{TEXT_RESULT}\n\n{note}"
    assert result.output_blocks == [*text_blocks, {"type": "text", "text": note}]
    assert not result.assets and result.image_generation_prompt is None
    assert [event.status for event in result.events if event.tool_name == "image_generation"] == ["failed"]


@pytest.mark.parametrize("mixed_agent", IMAGE_MODELS, indirect=True)
@pytest.mark.parametrize("prompt,image_first", [(TEXT_FIRST, False), (IMAGE_FIRST, True)], ids=["text-first", "image-first"])
@pytest.mark.parametrize("receipt", ["completed", "pending", "missing", "wrong-revision"])
def test_frozen_mixed_chat_keeps_prepared_text_and_only_reads_matching_receipts(mixed_agent, prompt, image_first, receipt):
    agent = mixed_agent
    prepared = AgentRunResult(
        content=TEXT_RESULT, provider="text", platform="local", rounds=2, status="done",
        output_blocks=[{"type": "text", "text": "欢迎光临。"}, {"type": "text", "text": "快来看看。一起玩吧。"}],
        events=[ToolEvent(round=2, tool_call_id="legacy-text", tool_name="legacy_text", status="done", message="文案完成")],
        model_selection=agent.selection,
    )
    agent.store.start_run(RUN_ID, conversation_id=agent.conversation_id, task_id=None,
                          user_content=prompt, model_selection=agent.selection)
    assert agent.store.checkpoint_mixed_text(RUN_ID, prepared)
    assert agent.store.interrupt_active_runs() == 1

    receipt_selection = dict(agent.image_selection)
    if receipt == "wrong-revision":
        receipt_selection["connection_revision"] += 1
    stored = None
    if receipt != "missing":
        assert begin_generation(RUN_ID, agent.conversation_id, receipt_selection) is None
        if receipt != "pending":
            stored = persist_images(RUN_ID, _image_response(), receipt_selection["model_name"], prompt=SAVED_IMAGE_PROMPT)
    before = _image_ledger()

    # Use the opposite clause order on reconnect and try to replace the frozen image binding.
    opposite_prompt = TEXT_FIRST if image_first else IMAGE_FIRST
    result, events = asyncio.run(_stream(
        agent, opposite_prompt, routing_content=opposite_prompt,
        model_selection={**agent.selection, "image_selection": {**receipt_selection, "capability_status": "supported"}},
    ))

    assert [event.delta for event in events if event.type == "text_delta"] == [TEXT_RESULT]
    assert not any(event.event and event.event.tool_name == "image_generation" and event.event.status == "running"
                   for event in events)
    assert result.events[:1] == prepared.events
    assert result.model_selection["profile_id"] == agent.text_selection["profile_id"]
    if receipt == "completed":
        assert result.status == "done" and result.error is None
        assert result.assets == stored["assets"]
        assert result.image_generation_prompt == SAVED_IMAGE_PROMPT
        text_blocks, image_blocks = prepared.output_blocks, stored["output_blocks"]
        assert result.output_blocks == (image_blocks + text_blocks if image_first else text_blocks + image_blocks)
        assert result.content == "\n\n".join((IMAGE_CAPTION, TEXT_RESULT) if image_first else (TEXT_RESULT, IMAGE_CAPTION))
    else:
        code, guidance = {
            "pending": ("image_generation_uncertain", "请查看服务记录"),
            "missing": ("chat_image_confirmation_required", "确认图片建议或使用图片工作台"),
            "wrong-revision": ("image_operation_conflict", "模型配置版本不匹配"),
        }[receipt]
        _assert_partial_result(result, prepared.output_blocks, code, guidance)

    replay, _ = asyncio.run(_stream(agent, "再次重连"))
    assert replay == result
    assert _image_ledger() == before
    agent.text_model.generate.assert_not_called()


@pytest.mark.parametrize("mixed_agent", IMAGE_MODELS, indirect=True)
def test_forged_fresh_mixed_selection_keeps_text_but_cannot_submit_an_image(mixed_agent):
    agent = mixed_agent
    forged_binding = {**agent.image_selection, "connection_revision": 99, "capability_status": "supported"}
    result, _ = asyncio.run(_stream(
        agent, IMAGE_FIRST,
        model_selection={**agent.selection, "image_selection": forged_binding, "image_confirmed": True},
    ))

    _assert_partial_result(result, [{"type": "text", "text": TEXT_RESULT}],
                           "chat_image_confirmation_required", "确认图片建议或使用图片工作台")
    assert _image_ledger() == ([], [])
    text_requests = [call.args[0] for call in agent.text_model.generate.await_args_list]
    assert text_requests and all(not request.image_generation for request in text_requests)
    assert any(message.role == "user" and message.content == TEXT_CLAUSE
               for request in text_requests for message in request.messages)
    assert all(IMAGE_CLAUSE not in request.model_dump_json() for request in text_requests)


def test_mixed_run_does_not_generate_an_image_when_text_fails(mixed_agent):
    agent = mixed_agent
    agent.text_model.generate.side_effect = ModelProviderError("text_rejected", "文字模型不可用")
    result, _ = asyncio.run(_stream(agent, IMAGE_FIRST, expected_terminal="error"))

    agent.text_model.generate.assert_awaited_once()
    assert result.content == "文字模型不可用"
    assert result.status == "failed"
    assert result.error and result.error.code == "text_rejected"
    assert _image_ledger() == ([], [])
