"""Execute the bundled image skill within one chat run."""
from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable
from uuid import NAMESPACE_URL, uuid5

from ..agent.image_delivery import verify_image_delivery
from ..agent.image_routing import ImageIntent, decide_image_route
from ..agent.run_store import AgentRunStore
from ..domain import AgentRunResult, ToolError, ToolEvent
from ..models.base import ModelProviderError
from ..secret_store import SecretStoreUnavailable
from .chat_image_edit import chat_edit_source, explicit_image_edit
from .image_assets import IMAGE_REPEAT_PREFIX, IMAGE_REPEAT_SUFFIX, image_text_signals
from .image_followup import previous_image_operation
from .studio_generate import GenerateIn, submission_error_message, submit
from .studio_library import history_item

IMAGE_SKILL_ID = "imagegen"
_REVIEW_REASONS = {
    "missing_review_input": "缺少待检查的图片或画面要求。",
    "asset_outside_conversation": "成品不属于当前会话。",
    "source_outside_conversation": "参考图片不属于当前会话。",
    "asset_unavailable": "无法读取或验证成品图片。",
    "vision_model_unavailable": "视觉模型暂不可用。",
    "no_vision_model_in_data_boundary": "当前图片服务的数据边界内没有可用的视觉模型。",
    "edit_source_unavailable": "原图已不可用，或授权已撤回。",
    "vision_request_failed": "视觉模型调用失败。",
    "invalid_vision_response": "视觉模型未返回可用的检查结果。",
}
_REFERENCE_PREFIX = re.compile(
    r"^(?:(?:请|帮我|麻烦你)\s*)*(?:参考|参照|借鉴|基于)\s*"
    r"(?:我上传的(?:这张)?|附件里的?|这张|上一张|刚才的|原)?(?:参考图|图片|照片|海报|图)"
    r"(?:的(?:配色|风格|构图|画风|布局))?[，,：:\s]*",
)


def prepare_image_skill(conversation_id: int, text: str, attachments: list[dict]) -> tuple[dict | None, str]:
    """解析显式技能下的操作及其授权来源图片；缺少条件时返回需要用户补充的说明。"""
    text = text.strip()
    reference_text = _REFERENCE_PREFIX.sub("", text, count=1)
    has_reference_clause = reference_text != text
    followup = previous_image_operation(text)
    subject = reference_text
    if reference_text.startswith(IMAGE_REPEAT_PREFIX) and reference_text.endswith(IMAGE_REPEAT_SUFFIX):
        subject = reference_text[len(IMAGE_REPEAT_PREFIX):-len(IMAGE_REPEAT_SUFFIX)]
    edit = followup == "edit" or explicit_image_edit(text)
    # 历史图片指代只决定操作类型，不能覆盖本轮的暂缓或文字交付要求。
    deferred, text_only = image_text_signals(subject)
    if explicit_image_edit(text):
        text_only = False
    route = decide_image_route(ImageIntent("edit" if edit else "generate", "skill", deferred=deferred, text_only=text_only))
    if route.action == "text":
        return None, "这条消息是提问或文字任务，没有生成图片。请直接描述要生成的画面，或说明要修改哪张图及具体改动。"
    if route.action != "execute":
        return None, route.message
    mode = "edit" if edit else "generate"
    source = None
    if mode == "edit" or followup or has_reference_clause or any(item['kind'] == 'image' for item in attachments):
        try:
            source, notice = chat_edit_source(conversation_id, attachments, text)
        except ValueError as error:
            return None, str(error)
        if source is None:
            return None, notice or "请发送一张需要使用的图片，并勾选“模型看图”。"
    intent = "修改指定原图，只做用户要求的改动，保留其余主体和细节。" if mode == "edit" else (
        "生成一张全新的图。按用户说明借鉴参考图，保持两者各自的用途。" if source else "按用户要求生成一张新图。"
    )
    prompt = f"{intent}\n用户要求（含须逐字呈现的文案）：\n{text}"
    if len(prompt) > 8000:
        return None, "图片要求过长，请缩短后重试。"
    return {"mode": mode, "source": source, "prompt": prompt, "requirements": text}, ""


async def run_image_skill(
    run_id: str,
    conversation_id: int,
    request: dict,
    emit: Callable[[ToolEvent, str], Awaitable[None]],
) -> AgentRunResult:
    """Submit once, wait for an asset receipt, and run a visual check before delivery."""
    from ..agent.image_review import review_image_assets

    events: list[ToolEvent] = []

    async def stage(name: str, status: str, message: str, progress: str, **data) -> None:
        event = ToolEvent(round=1, tool_call_id=f"{run_id}:{name}", tool_name=name,
                          status=status, message=message, data=data)
        events[:] = [item for item in events if item.tool_name != name]
        events.append(event)
        await emit(event, progress)

    operation_id = uuid5(NAMESPACE_URL, f"tuantuan:imagegen:{run_id}")
    task_id = str(operation_id)
    await stage("image_generation", "running", "正在提交图片任务", "submitting", task_id=task_id)
    try:
        await submit(GenerateIn(request_id=operation_id, prompt=request['prompt']),
                     conversation_id=conversation_id, agent_mode=request['mode'], agent_source=request['source'],
                     agent_run_id=run_id)
    except (ValueError, ModelProviderError, SecretStoreUnavailable) as error:
        message = submission_error_message(error)
        await stage("image_generation", "failed", message, "generation_failed", task_id=task_id)
        return AgentRunResult(content=message, provider="local", platform="local", rounds=1, events=events,
                              status="failed", error=ToolError(code="image_submit_failed", message=message))

    await stage("image_generation", "running", "图片任务已提交，正在等待成品", "generating", task_id=task_id)
    store = AgentRunStore()
    while (task := history_item(task_id)) and task['status'] == 'running':
        if store.is_cancel_requested(run_id):
            raise asyncio.CancelledError
        await asyncio.sleep(1)
    if store.is_cancel_requested(run_id):
        raise asyncio.CancelledError
    if not task or task['status'] != 'done' or not task['assets']:
        status = task['status'] if task else 'unknown'
        message = (task and task['error']) or "暂未确认图片结果，请查看图片任务。"
        await stage("image_generation", "failed", message, "generation_failed", task_id=task_id, task_status=status)
        return AgentRunResult(content=message, provider="local", platform="local", rounds=1, events=events,
                              status="failed", error=ToolError(code=f"image_task_{status}", message=message))

    assets = task['assets']
    asset_ids = [asset['id'] for asset in assets]
    # 任务状态为 done 只说明服务端结束，是否有可读的成品要看落库回执，不采信文字说明。
    delivery, code = verify_image_delivery(conversation_id, asset_ids)
    contract = {"contract_version": 1, "verification": [delivery.model_dump(mode="json")]}
    if code:
        await stage("image_generation", "failed", delivery.reason, "generation_failed", task_id=task_id, task_status="done", **contract)
        return AgentRunResult(content=delivery.reason, provider="local", platform="local", rounds=1, events=events,
                              status="failed", error=ToolError(code=code, message=delivery.reason))
    await stage("image_generation", "done", "成品已就绪", "image_ready", task_id=task_id, asset_ids=asset_ids, **contract)
    await stage("image_review", "running", "正在检查主体、构图和画面文字", "reviewing", task_id=task_id)
    review = await review_image_assets(conversation_id, assets, requirements=request['requirements'], source=request['source'])
    if store.is_cancel_requested(run_id):
        raise asyncio.CancelledError
    verdict = review['status']
    titles = {"pass": "图片已生成，主体、构图和画面文字已检查。",
              "needs_revision": "图片已生成，视觉检查发现需要修改的地方。",
              "unverified": "图片已生成，视觉检查未能完成。"}
    message = titles[verdict]
    details = [check['evidence'] for check in review['checks'] if check['status'] != 'pass']
    if review.get('reason'):
        details.append(_REVIEW_REASONS.get(review['reason'], '视觉检查暂不可用。'))
    if details:
        message += "\n\n" + "\n".join(f"- {detail}" for detail in details)
    await stage("image_review", "done" if verdict == 'pass' else "failed", titles[verdict],
                "review_unverified" if verdict == 'unverified' else "reviewed", task_id=task_id, review=review)
    return AgentRunResult(content=message, provider="local", platform="local", rounds=1, events=events,
                          assets=assets, image_generation_prompt=request['prompt'],
                          output_blocks=[{"type": "text", "text": message},
                                         *({"type": "image", "asset_id": asset['id']} for asset in assets)])
