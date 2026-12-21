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
from .image_assets import IMAGE_REPEAT_PREFIX, IMAGE_REPEAT_SUFFIX, _QUOTE, image_text_signals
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


# 只识别独立的检查指令，避免把海报文案、否定句或画面里的检查动作当作调用授权。
_REVIEW = re.compile(
    r"(?:^|[，,。；;！!\n]\s*|(?<!不)(?=并检查|并核对|并校对))(?:并且|并|然后|再|顺便)?"
    r"(?:生成后|出图后|完成后|改好后|修改后)?"
    r"(?:请|帮我|再|只|做一次|进行)*\s*(?P<instruction>视觉检查|检查|核对|校对|看看(?=这张图|上一张图|有没有错别字))"
    r"(?:一下)?(?:上一张|这张|刚才的|生成的|刚(?:才)?生成的|成品|这幅图|图|画面|海报|文字|主体|构图|"
    r"有没有|是否|错别字|[。！!?？\s]|$)"
)


def _strip_review_clause(text: str, masked: str, match: re.Match[str]) -> str:
    """仅剥离独立的检查指令子句，保留其前后的画面与风格要求。"""
    matched = match.group(0)
    if matched and matched[-1] in "，,。；;！!?？\n":
        clause_end = match.end()
    else:
        tail_sep = re.search(r"[，,。；;！!?？\n]", masked[match.end():])
        clause_end = match.end() + (tail_sep.end() if tail_sep else len(masked) - match.end())
    before = text[:match.start()].rstrip(" ，,。；;！!\n")
    after = text[clause_end:].lstrip(" ，,。；;！!\n")
    if before and after:
        return f"{before}，{after}"
    return before or after


def prepare_image_skill(conversation_id: int, text: str, attachments: list[dict]) -> tuple[dict | None, str]:
    """解析显式技能下的操作及其授权来源图片；缺少条件时返回需要用户补充的说明。"""
    text = text.strip()
    requirements = text
    masked = _QUOTE.sub(lambda m: "\ufffc" * len(m[0]), text)
    repeat = text.startswith(IMAGE_REPEAT_PREFIX) and text.endswith(IMAGE_REPEAT_SUFFIX)
    check = None if repeat else _REVIEW.search(masked)
    if check and image_text_signals(text[check.start("instruction"):])[0]:
        return None, "已暂缓图片任务，请确认画面要求后再发送。"
    if check and check.start() == 0:
        if attachments:
            return None, "检查已生成的图片时，请移除附件后指定上一张图。"
        source, _ = chat_edit_source(conversation_id, [], text)
        if not source:
            return None, "未能确定要检查的成图，请确认当前对话中有一张可用的上一张图。"
        return {"mode": "review", "source": source, "requirements": text}, ""
    # 检查要求不写入绘图提示词，也不让上一次的检查指令随续图自动执行。
    if check:
        text = _strip_review_clause(text, masked, check)
        if not text:
            return None, "请先说明要生成或修改的画面。"
    if repeat:
        inner = text[len(IMAGE_REPEAT_PREFIX):-len(IMAGE_REPEAT_SUFFIX)]
        inner_masked = masked[len(IMAGE_REPEAT_PREFIX):-len(IMAGE_REPEAT_SUFFIX)]
        previous = _REVIEW.search(inner_masked)
        if previous:
            text = IMAGE_REPEAT_PREFIX + _strip_review_clause(inner, inner_masked, previous) + IMAGE_REPEAT_SUFFIX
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
    return {"mode": mode, "source": source, "prompt": prompt, "requirements": requirements,
            "review_requested": bool(check)}, ""


async def run_image_skill(
    run_id: str,
    conversation_id: int,
    request: dict,
    emit: Callable[[ToolEvent, str], Awaitable[None]],
) -> AgentRunResult:
    """根据已解析的请求交付成图或单独检查已有图片，借助 emit 汇报阶段并传播取消。"""
    from ..agent.image_review import review_image_assets

    events: list[ToolEvent] = []

    async def stage(name: str, status: str, message: str, progress: str, **data) -> None:
        event = ToolEvent(round=1, tool_call_id=f"{run_id}:{name}", tool_name=name,
                          status=status, message=message, data=data)
        events[:] = [item for item in events if item.tool_name != name]
        events.append(event)
        await emit(event, progress)

    store = AgentRunStore()

    async def review_result(assets: list[dict], task_id: str | None = None) -> str:
        standalone = task_id is None
        task_data = {} if standalone else {"task_id": task_id}
        await stage("image_review", "running", "正在检查主体、构图和画面文字", "reviewing", **task_data)
        review = await review_image_assets(conversation_id, assets, requirements=request['requirements'], source=None if standalone else request['source'])
        if store.is_cancel_requested(run_id):
            raise asyncio.CancelledError
        verdict = review['status']
        titles = {"pass": "图片已生成，主体、构图和画面文字已检查。",
                  "needs_revision": "图片已生成，视觉检查发现需要修改的地方。",
                  "unverified": "图片已生成，视觉检查未能完成。"}
        if standalone:
            titles = {"pass": "图片检查已完成。", "needs_revision": "图片检查发现需要修改的地方。", "unverified": "视觉检查未能完成。"}
        message = titles[verdict]
        details = [check['evidence'] for check in review['checks'] if standalone or check['status'] != 'pass']
        if review.get('reason'):
            details.append(_REVIEW_REASONS.get(review['reason'], '视觉检查暂不可用。'))
        if details:
            message += "\n\n" + "\n".join(f"- {detail}" for detail in details)
        await stage("image_review", "done" if verdict == 'pass' else "failed", titles[verdict],
                    "review_unverified" if verdict == 'unverified' else "reviewed", **task_data, review=review)
        return message

    if request["mode"] == "review":
        message = await review_result([{"id": request["source"]["id"]}])
        return AgentRunResult(content=message, provider="local", platform="local", rounds=1, events=events)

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
    message = "图片已修改。" if request["mode"] == "edit" else "图片已生成。"
    if request.get("review_requested"):
        message = await review_result(assets, task_id)
    return AgentRunResult(content=message, provider="local", platform="local", rounds=1, events=events,
                          assets=assets, image_generation_prompt=request['prompt'],
                          output_blocks=[{"type": "text", "text": message},
                                         *({"type": "image", "asset_id": asset['id']} for asset in assets)])
