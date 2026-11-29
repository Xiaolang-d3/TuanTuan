"""Recover old mixed chat turns without submitting an image request."""
from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from ..chat.image_assets import read_generation
from ..domain.agent import AgentRunResult, AgentStreamEvent, ToolError, ToolEvent
from ..models.base import ModelProviderError
from ..observability.model_context import public_model_selection
from .model_binding import is_bound_selection

if TYPE_CHECKING:
    from .run_store import AgentRunStore

logger = logging.getLogger(__name__)


async def complete_mixed_image(
    text: AgentRunResult,
    mixed: tuple[str, str, bool],
    selection: dict | None,
    *,
    run_id: str | None,
    conversation_id: int | None,
    store: AgentRunStore | None,
    prepared: bool,
) -> AgentRunResult:
    _, _, image_first = mixed
    try:
        if store is None or not run_id or conversation_id is None:
            raise ModelProviderError("image_run_required", "缺少可恢复的对话运行，未调用生图模型")
        if store.is_cancel_requested(run_id) or (not prepared and not store.checkpoint_mixed_text(run_id, text)):
            return mixed_image_partial_result(text, ToolError(code="user_cancelled", message="文字已完成，图片未生成"), status="cancelled")
        if not is_bound_selection(selection):
            raise ModelProviderError("image_model_required", "未配置可用的生图模型；请在模型设置中配置后前往图片工作台")
        cached = read_generation(run_id, conversation_id, public_model_selection(selection))
        if cached is None:
            raise ModelProviderError("chat_image_confirmation_required", "未提交本次图片请求。请确认图片建议或使用图片工作台。")
        image = AgentRunResult(**cached, provider=str(selection["profile_id"]), platform=text.platform, rounds=1)
    except ModelProviderError as exc:
        return mixed_image_partial_result(text, ToolError(code=exc.code, message=str(exc), retryable=False))
    except Exception:
        logger.exception("Could not complete the mixed image leg for run %s", run_id)
        return mixed_image_partial_result(text, ToolError(code="mixed_image_unavailable", message="无法确认图片结果，请勿自动重试", retryable=False))

    text_blocks = _blocks(text)
    image_blocks = _blocks(image)
    content = (image.content, text.content) if image_first else (text.content, image.content)
    return text.model_copy(update={
        "content": "\n\n".join(filter(None, content)),
        "assets": text.assets + image.assets,
        "output_blocks": image_blocks + text_blocks if image_first else text_blocks + image_blocks,
        "events": text.events + image.events,
        "rounds": text.rounds + image.rounds,
        "image_generation_prompt": image.image_generation_prompt,
    })


def _blocks(result: AgentRunResult) -> list[dict]:
    return result.output_blocks or ([{"type": "text", "text": result.content}] if result.content else [])


def mixed_image_partial_result(
    text: AgentRunResult, error: ToolError, *, status: str = "failed", events: list[ToolEvent] | None = None,
) -> AgentRunResult:
    note = f"图片部分：{error.message}"
    outcome = events or [ToolEvent(round=text.rounds + 1, tool_call_id="mixed-image-outcome",
                                   tool_name="image_generation", status=status, message=error.message)]
    return text.model_copy(update={
        "content": f"{text.content}\n\n{note}" if text.content else note,
        "output_blocks": [*_blocks(text), {"type": "text", "text": note}],
        "events": text.events + outcome,
        "status": status,
        "error": error,
        "stop_reason": error.code,
    })
