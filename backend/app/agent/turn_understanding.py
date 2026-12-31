"""确定本轮初始路由并换算语义分类结果；不调用模型，不读写运行上下文。"""
from __future__ import annotations

from collections.abc import Collection
from dataclasses import dataclass
from pathlib import Path

from ..domain import AgentMessage, ModelResponse
from ..domain.agent import TaskContract
from ..search_options import WebSearchOptions
from ..tooling import WEB_EVIDENCE_TOOLS, ToolSpec
from .capability_resolver import TaskRoute, forbids_public_web
from .egress_policy import SEARCH_TOOL_NAME
from . import image_routing
from .image_routing import ImageIntent, ImageRoute, decide_image_route
from .orchestration import TaskUnderstanding, parse_task_understanding, refine_route_from_classifier, route_task
from .resume_policy import user_intent_preview
from .tool_batch import _requires_search
from .turn_preparation import scope_attachments
from .web_react import LOCAL_READ_TOOLS

_CONTINUE_REPLIES = frozenset({"继续", "接着做", "继续做"})


@dataclass(frozen=True)
class TurnRoute:
    """分类前的路由及其约束。

    web_unavailable 表示本轮必须联网但搜索工具未注册，调用方应直接失败。
    available_tools 已扣除禁止联网和附件限定范围下不可用的工具。
    """

    route: TaskRoute
    history: list[AgentMessage]
    original_request: str | None
    attachment_scope: tuple[tuple[str, str], ...] | None
    available_tools: frozenset[str]
    web_forbidden: bool
    force_web: bool
    web_unavailable: bool
    recent_user_context: str
    classification_content: str
    request_goal: str


@dataclass(frozen=True)
class Classification:
    """语义分类修正后的路由与目标。unrouted_image 非空时，本轮只能返回图片未执行的说明。"""

    route: TaskRoute
    understanding: TaskUnderstanding | None
    task_goal: str
    needs_public_web: bool
    unrouted_image: ImageRoute | None = None


def initial_route(
    current: AgentMessage, history: list[AgentMessage], routing_text: str, *,
    task_context: str | None, previous_contract: TaskContract | None, registered_tools: Collection[str],
    tool_specs: dict[str, ToolSpec], options: WebSearchOptions | None,
    conversation_id: int | None, db_path: Path | None,
) -> TurnRoute:
    """按用户原话、上一版契约和检索设置给出最少权限的规则路由及分类输入。

    参数：current 为本轮用户消息，history 为已限长的对话历史，task_context 为澄清前的原任务，
    registered_tools 为本次运行注册的工具名，options 为本轮联网设置。
    返回：TurnRoute，其中 history 已按附件范围筛选。
    """
    original_request = previous_contract.request if previous_contract else task_context
    if original_request is None and routing_text.strip() in _CONTINUE_REPLIES:
        original_request = next((user_intent_preview(message, limit=None) for message in reversed(history)
                                 if message.role == "user" and not message.payload.get("retained_evidence")), None)
    history, attachment_scope = scope_attachments(
        current, history, routing_text, original_request, previous_contract.attachment_scope if previous_contract else None,
        task_context is not None, conversation_id, db_path,
    )
    web_forbidden = (forbids_public_web(routing_text) or bool(previous_contract and previous_contract.offline)
                     or bool(original_request and forbids_public_web(original_request)))
    force_web = _requires_search(options) and not web_forbidden
    available_tools = set(registered_tools)
    if web_forbidden or (options is not None and not options.enabled):
        available_tools -= WEB_EVIDENCE_TOOLS
    if attachment_scope is not None:
        available_tools -= LOCAL_READ_TOOLS
    recent_user_context = "\n".join(
        user_intent_preview(message) for message in history if message.role == "user"
    )[-4000:]
    return TurnRoute(
        route=route_task(routing_text, available_tools, tool_specs=tool_specs),
        history=history,
        original_request=original_request,
        attachment_scope=attachment_scope,
        available_tools=frozenset(available_tools),
        web_forbidden=web_forbidden,
        force_web=force_web,
        web_unavailable=force_web and SEARCH_TOOL_NAME not in registered_tools,
        recent_user_context=recent_user_context,
        classification_content=(
            f"先前用户任务与澄清：\n{task_context}\n本轮最新答复（优先）：\n{routing_text}"
            if task_context is not None else
            f"最近用户请求（仅供理解指代）：\n{recent_user_context}\n本轮最新请求（优先）：\n{routing_text}"
            if recent_user_context else routing_text
        ),
        request_goal=f"原任务：{original_request}\n最新要求：{routing_text}" if original_request is not None else routing_text,
    )


def apply_classification(
    classified: ModelResponse, turn: TurnRoute, routing_text: str, tool_specs: dict[str, ToolSpec], *,
    follow_up: bool, expects_draft: bool, needs_public_web: bool,
) -> Classification:
    """用分类模型的回复修正路由、任务目标和联网需求。

    参数：classified 为分类阶段的模型回复，follow_up 表示本轮是澄清后的答复，
    expects_draft、needs_public_web 为规则判断的初值。
    返回：Classification。分类输出无效时 understanding 为 None，路由仍按回复修正，目标和联网需求沿用初值。
    """
    route = refine_route_from_classifier(
        turn.route, routing_text, set(turn.available_tools), classified, tool_specs=tool_specs, force=follow_up,
    )
    understanding = parse_task_understanding(classified)
    if understanding is None:
        return Classification(route, None, turn.request_goal, needs_public_web)
    if understanding.image_request not in (None, "none"):
        from ..chat.image_assets import image_text_signals

        # 语义分类只能说明用户想要图片，不授予付费执行权；它与暂缓、文字交付信号冲突时按文字处理。
        deferred, text_only = image_text_signals(routing_text)
        image_route = decide_image_route(
            ImageIntent(understanding.image_request, "semantic", deferred=deferred, text_only=text_only),
            # 按模块属性读取，测试替换配置检查时才能生效。
            service_available=image_routing.image_service_available())
        if image_route.action in {'require_authorization', 'unavailable', 'clarify'}:
            if not (expects_draft or understanding.expects_draft):
                return Classification(route, understanding, turn.request_goal, needs_public_web, unrouted_image=image_route)
            # 其他正文仍可独立完成，图片义务保留但不发起调用。
            understanding = understanding.model_copy(update={'image_count': understanding.image_count or 1})
    goal = understanding.goal.strip()
    return Classification(
        route=route,
        understanding=understanding,
        task_goal=f"{turn.request_goal}\n任务理解（参考）：{goal}" if goal and goal != turn.request_goal else turn.request_goal,
        needs_public_web=(understanding.kind == "web_search" or "public_web" in understanding.sources
                          if understanding.sources is not None
                          else needs_public_web or understanding.kind == "web_search"),
    )
