from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from ..domain import (
    AgentMessage, AgentPlan, AgentPlanStep, AgentRunResult, AgentStreamEvent, ModelResponse, ToolCall,
    ToolError, ToolEvent, ToolResult,
)
from ..tooling import ToolSpec
from ..search_options import WebSearchOptions
from ..tools import ToolContext
from .capability_resolver import user_urls
from .web_react import LOCAL_READ_TOOLS, REVIEW_EVENTS
from .egress_policy import SEARCH_TOOL_NAME, EgressState, normalize_query
from .orchestration import INTERRUPT_TOOLS, WORKSPACE_TOOLS, tool_progress_message
from .completion import task_observations
from .plan_execution import accepts_call, dependency_plan, ready_steps
from .progress import clarification_repair_reason
from .presentation_delivery import reviewed_summary
from .run_cancellation import RunCancellationRequested
from .tool_executor import ToolExecutor
from .run_context import RunContext, _web_source_urls, publish

if TYPE_CHECKING:
    from ..library.attachment_readings import AttachmentReadings


def _requires_search(options: WebSearchOptions | None) -> bool:
    return options is not None and options.enabled and options.strategy == "required"


def _completed_web_queries(messages: list[AgentMessage]) -> set[str]:
    return {
        normalize_query(str(message.payload.get("query") or message.payload.get("observed_arguments", {}).get("query")
                            or message.payload.get("arguments", {}).get("query") or ""))
        for message in messages
        if message.role == "tool" and message.payload.get("tool_name") == SEARCH_TOOL_NAME
        and message.payload.get("status") == "done" and not message.payload.get("replayed")
    }


def _tool_call_fingerprint(name: str, arguments: dict) -> str:
    """Return a stable, opaque identity for one semantic tool invocation."""
    encoded = json.dumps(
        {"name": name, "arguments": arguments},
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _ready_call(ctx: RunContext, call: ToolCall) -> AgentPlanStep | None:
    observations = [message for message in task_observations(ctx.messages, ctx.plan)
                    if message.payload.get("revision") == ctx.plan.revision
                    and (message.payload["tool_name"] not in {"create_presentation", "get_presentation"}
                         or message.payload.get("job", {}).get("conversation_id") == ctx.conversation_id)]
    allowed = ctx.executable_tools.intersection(ctx.route.allowed_tools)
    return next((step for step in ready_steps(ctx.plan, observations, allowed)
                 if accepts_call(step, call, observations)), None)


def _can_parallelize_tool_batch(
    ctx: RunContext, response: ModelResponse, tool_specs: dict[str, ToolSpec],
) -> list[str] | None:
    if len(response.tool_calls) <= 1:
        return None
    reserved = set()
    for call in response.tool_calls:
        if call.name == "ask_user" or call.name == SEARCH_TOOL_NAME:
            return None
        if call.name not in ctx.executable_tools:
            return None
        spec = tool_specs.get(call.name)
        if spec is None or spec.risk != "read_only" or spec.requires_confirmation:
            return None
        if dependency_plan(ctx.plan):
            # 同批不能预支前一步的成功，也不能并发占用同一个计划步骤。
            step = _ready_call(ctx, call)
            if not step or step.id in reserved:
                return None
            reserved.add(step.id)
    if ctx.budget.stop_reason():
        return None
    if ctx.budget.state.tool_calls + len(response.tool_calls) > ctx.budget.limits.max_tool_calls:
        return None
    fingerprints = [_tool_call_fingerprint(call.name, call.arguments) for call in response.tool_calls]
    if len(set(fingerprints)) != len(response.tool_calls):
        return None
    if any(fp in ctx.completed_tool_calls for fp in fingerprints):
        return None
    return fingerprints


@dataclass(frozen=True, kw_only=True)
class ToolBatch:
    """执行当前批次，审批、取消和重规划沿用本轮绑定的运行时服务。"""

    executor: ToolExecutor
    clock: Callable[[], float]
    search_options: WebSearchOptions | None
    egress: EgressState | None
    readings: AttachmentReadings | None
    document_db_path: str | Path | None
    model_provider: str
    current_model_selection: Callable[[], dict[str, object]]
    cancel_requested: Callable[[str | None], bool]
    cancelled_run_result: Callable[[str, int, list[ToolEvent], AgentPlan | None], AgentRunResult]
    check_tool_approval: Callable[[RunContext, ToolCall, ToolSpec, int], Awaitable[AgentRunResult | None]]
    evaluate_tool_outcome: Callable[
        [RunContext, ToolCall, ToolResult, int, dict[str, ToolSpec], ToolError | None, int],
        Awaitable[tuple[Literal["next", "break", "return"], AgentRunResult | None, ToolError | None, int]],
    ]
    execute_tool_with_retry: Callable[..., Awaitable[ToolResult]]

    async def run(
        self, ctx: RunContext, response: ModelResponse, round_number: int,
        tool_specs: dict[str, ToolSpec], invalid_argument_retries: int,
    ) -> tuple[AgentRunResult | None, ToolError | None, int]:
        """执行一批工具并按请求顺序记录结果，回传终止结果、轮次错误和累计参数重试次数。"""
        fingerprints = _can_parallelize_tool_batch(ctx, response, tool_specs)
        if pair := self._planned_web_pair(ctx, response, tool_specs):
            calls, fingerprints = pair
            response = response.model_copy(update={"tool_calls": calls})
        selected_platform = ctx.platform
        event_callback = ctx.event_callback
        run_id = ctx.run_id
        route = ctx.route
        messages = ctx.messages
        events = ctx.events
        assistant_payload: dict[str, Any] = {
            "tool_calls": [call.model_dump(mode="json") for call in response.tool_calls]
        }
        reasoning_items = response.provider_metadata.get("responses_reasoning_items")
        if isinstance(reasoning_items, list) and reasoning_items:
            # Replayed to Responses API on the next turn (store=False keeps nothing upstream).
            assistant_payload["responses_reasoning_items"] = reasoning_items
        thinking_blocks = response.provider_metadata.get("thinking_blocks")
        if isinstance(thinking_blocks, list) and thinking_blocks:
            # Anthropic requires the signed thinking blocks back with the
            # tool results to continue extended thinking across tool turns.
            assistant_payload["thinking_blocks"] = thinking_blocks
        messages.append(
            AgentMessage(
                role="assistant",
                content=response.content,
                payload=assistant_payload,
            )
        )
        round_error: ToolError | None = None
        if fingerprints is not None:
            return await self._run_parallel_tool_batch(
                ctx, response, round_number, tool_specs, fingerprints, invalid_argument_retries,
            )
        for call_index, tool_call in enumerate(response.tool_calls):
            if self.cancel_requested(run_id):
                return self.cancelled_run_result(
                    selected_platform, round_number, events, ctx.plan
                ), None, invalid_argument_retries
            reason = ctx.budget.stop_reason()
            if reason:
                ctx.budget.state.finalization_reason = reason
                # Every declared call needs a matching tool response, even
                # when a batch reaches its limit midway through execution.
                for pending in response.tool_calls[call_index:]:
                    messages.append(AgentMessage(
                        role="tool", tool_call_id=pending.id,
                        content="此工具未执行：执行阶段已结束，将基于已有信息汇总。",
                        payload={"tool_name": pending.name, "status": "blocked", "error": {"code": reason}},
                    ))
                break
            if tool_call.name == "ask_user" and (reason := clarification_repair_reason(route.kind, tool_call.arguments, messages)):
                event = ToolEvent(
                    round=round_number, tool_call_id=tool_call.id, tool_name="clarification_validator",
                    status="running", message=reason, data={"question": tool_call.arguments.get("question", "")},
                )
                events.append(event)
                await publish(event_callback, AgentStreamEvent(type="agent_event", event=event))
                messages.append(AgentMessage(role="tool", tool_call_id=tool_call.id,
                                             content=reason, payload={"tool_name": "ask_user", "status": "blocked", "message": reason}))
                continue
            if tool_call.name not in ctx.executable_tools:
                message = f"风险门已阻止计划外工具：{tool_call.name}"
                event = ToolEvent(
                    round=round_number,
                    tool_call_id=tool_call.id,
                    tool_name=tool_call.name,
                    status="blocked",
                    message=message,
                    data={"route": route.kind},
                )
                events.append(event)
                await publish(
                    event_callback,
                    AgentStreamEvent(type="agent_event", event=event),
                )
                return AgentRunResult(
                    content=f"{message}。本次执行已终止，请调整要求后重新提问。",
                    provider=self.model_provider,
                    model_selection=self.current_model_selection(),
                    platform=selected_platform,
                    rounds=round_number,
                    status="failed",
                    error=ToolError(code="tool_not_planned", message=message),
                    events=events,
                    plan=ctx.plan,
                ), None, invalid_argument_retries
            plan_step, step_data = self._resolve_plan_step(ctx, tool_call)
            if dependency_plan(ctx.plan) and tool_call.name not in INTERRUPT_TOOLS and not plan_step:
                message = "当前调用没有匹配的就绪步骤，请核对前置回执和输入版本。"
                blocked = ToolError(code="plan_step_not_ready", message=message)
                round_error = round_error or blocked
                messages.append(AgentMessage(role="tool", tool_call_id=tool_call.id, content=message, payload={
                    "tool_name": tool_call.name, "status": "blocked", "error": blocked.model_dump(mode="json"),
                }))
                continue
            pending_approval = await self.check_tool_approval(
                ctx, tool_call, tool_specs[tool_call.name], round_number,
            )
            if pending_approval is not None:
                return pending_approval, None, invalid_argument_retries
            fingerprint, replayed, loop_failure = await self._guard_repeated_tool_call(
                ctx,
                tool_call,
                round_number=round_number,
            )
            if loop_failure is not None:
                return loop_failure, None, invalid_argument_retries
            if replayed:
                continue
            try:
                result = await self._execute_round_tool(ctx, tool_call, fingerprint, round_number, plan_step, step_data)
            except RunCancellationRequested:
                return self.cancelled_run_result(
                    selected_platform, round_number, events, ctx.plan
                ), None, invalid_argument_retries
            action, terminal, round_error, invalid_argument_retries = await self.evaluate_tool_outcome(
                ctx, tool_call, result, round_number, tool_specs, round_error, invalid_argument_retries,
            )
            if action == "return":
                return terminal, None, invalid_argument_retries
            if action == "break":
                break
        return None, round_error, invalid_argument_retries

    def _planned_web_pair(
        self, ctx: RunContext, response: ModelResponse, tool_specs: dict[str, ToolSpec],
    ) -> tuple[list[ToolCall], list[str]] | None:
        """只扩展已持久化的首步，忽略模型自行提出的同批调用。"""
        plan = ctx.plan
        initial = ctx.task_initial_call
        if (not plan or not plan.review_web_evidence or len(plan.steps) < 2
                or not initial or initial.name != SEARCH_TOOL_NAME or response.tool_calls != [initial]):
            return None
        options = self.search_options
        egress = self.egress
        spec = tool_specs.get(SEARCH_TOOL_NAME)
        if (not options or not options.enabled or not egress or egress.mixed
                or ctx.route.allowed_tools != (SEARCH_TOOL_NAME,) or SEARCH_TOOL_NAME not in ctx.executable_tools
                or not spec or spec.risk != "external_read" or spec.requires_confirmation):
            return None
        state, limits = ctx.budget.state, ctx.budget.limits
        # 两项都要有额度，不能假定首项一定会找到新证据。
        if (ctx.budget.stop_reason() or state.tool_calls + 2 > limits.max_tool_calls
                or state.web_search_calls + 2 > limits.max_web_search_calls
                or state.searches_without_progress + 2 > limits.max_searches_without_progress):
            return None
        calls = []
        queries = _completed_web_queries(ctx.messages)
        for step in plan.steps:
            query = step.search_query.strip()
            normalized = normalize_query(query)
            if (step.tool_name != SEARCH_TOOL_NAME or step.status != "pending" or step.depends_on
                    or len(query) < 2 or normalized in queries):
                continue
            calls.append(ToolCall(id=f"planned-initial-{step.id}", name=SEARCH_TOOL_NAME, arguments={"query": query}))
            queries.add(normalized)
            if len(calls) == 2:
                break
        if len(calls) != 2 or calls[0] != initial or calls[0].id == calls[1].id:
            return None
        fingerprints = [_tool_call_fingerprint(call.name, call.arguments) for call in calls]
        if ctx.completed_tool_calls.intersection(fingerprints):
            return None
        return calls, fingerprints

    async def _run_parallel_tool_batch(
        self,
        ctx: RunContext,
        response: ModelResponse,
        round_number: int,
        tool_specs: dict[str, ToolSpec],
        fingerprints: list[str],
        invalid_argument_retries: int,
    ) -> tuple[AgentRunResult | None, ToolError | None, int]:
        if self.cancel_requested(ctx.run_id):
            return self.cancelled_run_result(
                ctx.platform, round_number, ctx.events, ctx.plan
            ), None, invalid_argument_retries

        prepared: list[tuple[ToolCall, str, AgentPlanStep | None, dict[str, Any], ToolContext, str, float]] = []
        for tool_call, fingerprint in zip(response.tool_calls, fingerprints):
            # 仅并发检索的调用 ID 由计划生成，不能信任模型自报的步骤 ID。
            plan_step, step_data = self._resolve_plan_step(
                ctx, tool_call, planned_step=tool_call.id.removeprefix("planned-initial-")
                if tool_call.name == SEARCH_TOOL_NAME else None,
            )
            if plan_step is not None:
                plan_step.status = "running"
            started_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
            started_clock = self.clock()
            ctx.budget.record_call(tool_call.name)
            progress = ToolEvent(
                round=round_number,
                tool_call_id=tool_call.id,
                tool_name=tool_call.name,
                status="running",
                message=tool_progress_message(tool_call.name, tool_call.arguments),
                data={"arguments": tool_call.arguments, **step_data},
                started_at=started_at,
            )
            await publish(ctx.event_callback, AgentStreamEvent(type="agent_event", event=progress))
            prepared.append((
                tool_call, fingerprint, plan_step, step_data,
                self._build_tool_context(ctx, tool_call), started_at, started_clock,
            ))

        async def run_one(
            tool_call: ToolCall,
            fingerprint: str,
            tool_context: ToolContext,
            started_at: str,
            started_clock: float,
        ) -> tuple[ToolResult, list[ToolEvent], str, int]:
            retry_events: list[ToolEvent] = []

            async def buffer_retry(retry_number: int, error: ToolError) -> None:
                retry_events.append(
                    ToolEvent(
                        round=round_number,
                        tool_call_id=tool_call.id,
                        tool_name=tool_call.name,
                        status="running",
                        message=f"{tool_specs[tool_call.name].title}暂时失败，正在安全重试",
                        started_at=started_at,
                        data={"retry_number": retry_number, "error_code": error.code},
                    )
                )

            result = await self.executor.execute_with_retry(
                tool_call,
                tool_context,
                round_number=round_number,
                conversation_id=ctx.conversation_id,
                run_id=ctx.run_id,
                fingerprint=fingerprint,
                on_retry=buffer_retry,
            )
            result = self._normalize_tool_result(ctx, tool_call, result)
            completed_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
            duration_ms = max(0, round((self.clock() - started_clock) * 1000))
            return result, retry_events, completed_at, duration_ms

        tasks = [
            asyncio.create_task(run_one(tool_call, fingerprint, tool_context, started_at, started_clock))
            for tool_call, fingerprint, _, _, tool_context, started_at, started_clock in prepared
        ]
        cancelled_run = False
        completed_normally = False
        try:
            outcomes = await asyncio.gather(*tasks)
            completed_normally = True
        except RunCancellationRequested:
            cancelled_run = True
        finally:
            if not completed_normally:
                for task in tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        if cancelled_run:
            return self.cancelled_run_result(
                ctx.platform, round_number, ctx.events, ctx.plan
            ), None, invalid_argument_retries

        # 先按原始调用顺序落盘全部结果与消息，再评估失败/重规划，避免未闭合的 tool_call_id。
        for (tool_call, fingerprint, plan_step, step_data, _, started_at, _), (
            result, retry_events, completed_at, duration_ms
        ) in zip(prepared, outcomes):
            await self._record_round_tool_result(
                ctx,
                tool_call,
                fingerprint,
                round_number,
                result,
                plan_step=plan_step,
                step_data=step_data,
                started_at=started_at,
                completed_at=completed_at,
                duration_ms=duration_ms,
                retry_events=retry_events,
            )

        round_error: ToolError | None = None
        for (tool_call, _, _, _, _, _, _), (result, _, _, _) in zip(prepared, outcomes):
            action, terminal, round_error, invalid_argument_retries = await self.evaluate_tool_outcome(
                ctx, tool_call, result, round_number, tool_specs, round_error, invalid_argument_retries,
            )
            if action == "return":
                return terminal, None, invalid_argument_retries
            if action == "break":
                break
        return None, round_error, invalid_argument_retries

    def _resolve_plan_step(
        self, ctx: RunContext, tool_call: ToolCall, *, planned_step: str | None = None,
    ) -> tuple[AgentPlanStep | None, dict[str, Any]]:
        review_task = ctx.plan is not None and (ctx.plan.review_task_evidence or ctx.plan.review_web_evidence)
        if dependency_plan(ctx.plan):
            step = _ready_call(ctx, tool_call)
            return step, {"step_id": step.id, "revision": ctx.plan.revision} if step else {}
        decision_step = planned_step or next((event.data.get("step_id") for event in reversed(ctx.events)
                              if event.tool_name in REVIEW_EVENTS and (event.data.get("next_call") or {}).get("id") == tool_call.id), None)
        if review_task and ctx.plan.strategy:
            decision_step = planned_step or ctx.task_step_id
        plan_step = next((step for step in ctx.plan.steps if step.tool_name == tool_call.name
                          and (not decision_step or step.id == decision_step)), None) if ctx.plan else None
        step_data = {"step_id": plan_step.id, "revision": ctx.plan.revision} if review_task and plan_step else {}
        return plan_step, step_data

    def _build_tool_context(self, ctx: RunContext, tool_call: ToolCall) -> ToolContext:
        egress = self.egress
        document_attachment_ids = ()
        if tool_call.name == "create_presentation":
            # 技能说明位于当前任务之前，确认回复可以沿用该任务的附件，不能捎带历史任务的资料。
            attachment_payload = next((message.payload for message in reversed(ctx.messages)
                                       if message.role == "user" and (message.payload.get("document_targets")
                                                                     or message.payload.get("skill_binding"))), {})
            document_attachment_ids = tuple(dict.fromkeys(
                target["attachment_id"] for target in attachment_payload.get("document_targets", ())
                if target.get("source_kind") == "attachment"
            ))
        scope = ctx.contract.attachment_scope if ctx.contract else None
        readings = self.readings
        if (scope is None and readings and readings.required and tool_call.name in LOCAL_READ_TOOLS
                and not ctx.library_read_allowed):
            scope = tuple(readings.required)
        return ToolContext(
            platform_name=ctx.platform,
            agent_run_id=ctx.run_id,
            conversation_id=ctx.conversation_id,
            library_read_allowed=ctx.library_read_allowed,
            task_id=ctx.task_id,
            user_content=(reviewed_summary(ctx.contract, ctx.messages) or ctx.contract.request
                          if tool_call.name == 'create_presentation' and ctx.contract else ctx.user_content),
            document_attachment_ids=document_attachment_ids,
            attachment_scope=scope,
            web_search_mode=ctx.web_search_mode,
            web_search_options=self.search_options,
            require_external_query_approval=bool(egress and egress.mixed),
            approved_external_queries=tuple(egress.approved) if egress else (),
            # fetch_url 白名单 = 用户原话网址 ∪ 本轮搜索/读取来源。契约缺失时退回 user_content，
            # 残余风险：user_content 可能带附件正文，其中网址会进入白名单（仍受公网校验约束）。
            fetchable_urls=tuple(dict.fromkeys((
                *user_urls(ctx.contract.request if ctx.contract else ctx.user_content),
                *sorted(_web_source_urls(ctx.messages)),
            ))),
        )

    def _normalize_tool_result(self, ctx: RunContext, tool_call: ToolCall, result: ToolResult) -> ToolResult:
        if (tool_call.name == SEARCH_TOOL_NAME and _requires_search(self.search_options)
                and result.status == "done" and not any(
                    source.get("url", "").startswith(("http://", "https://"))
                    and str(source.get("excerpt") or source.get("snippet") or source.get("content") or "").strip()
                    for source in result.data.get("sources", [])
                )):
            message = "未找到可用的公开来源"
            return ToolResult(ok=False, status="failed", message=message,
                              error=ToolError(code="web_sources_not_found", message=message))
        if not (ctx.resumed and tool_call.name in LOCAL_READ_TOOLS):
            return result
        from ..library.document_context import bounded_document_messages
        message, = bounded_document_messages([
            AgentMessage(role="tool", content=result.message,
                         payload={**result.data, "tool_name": tool_call.name, "status": result.status}),
        ], ctx.conversation_id, library_read_allowed=ctx.library_read_allowed,
            db_path=self.document_db_path, revalidate_history=True, max_characters=None)
        return result.model_copy(update={"data": message.payload, "message": message.content})

    async def _record_round_tool_result(
        self,
        ctx: RunContext,
        tool_call: ToolCall,
        fingerprint: str,
        round_number: int,
        result: ToolResult,
        *,
        plan_step: AgentPlanStep | None,
        step_data: dict[str, Any],
        started_at: str,
        completed_at: str,
        duration_ms: int,
        retry_events: list[ToolEvent] | tuple[ToolEvent, ...] = (),
    ) -> None:
        for retry_event in retry_events:
            ctx.events.append(retry_event)
            await publish(ctx.event_callback, AgentStreamEvent(type="agent_event", event=retry_event))
        event = ToolEvent(
            round=round_number,
            tool_call_id=tool_call.id,
            tool_name=tool_call.name,
            status=result.status,
            message=result.message,
            # Persist only useful input fields for historical call details.
            data={**result.data, **step_data, **({"task_observation": True} if step_data else {}), "arguments": {
                key: tool_call.arguments[key]
                for key in ("query", "company_name") if key in tool_call.arguments
            }},
            started_at=started_at,
            completed_at=completed_at,
            duration_ms=duration_ms,
        )
        ctx.events.append(event)
        if ctx.brief_delivery and ctx.brief_delivery.pending_search:
            ctx.brief_delivery.search_attempted = True
            ctx.brief_delivery.pending_search = None
        ctx.budget.record_result(tool_call.name, result)
        await publish(ctx.event_callback, AgentStreamEvent(type="agent_event", event=event))
        if result.status == "done":
            ctx.completed_tools.add(tool_call.name)
            ctx.completed_tool_calls.add(fingerprint)
        if plan_step is not None:
            plan_step.status = (
                "done" if result.status == "done"
                else "blocked" if result.status in {"blocked", "waiting_approval"}
                else "failed"
            )
        if dependency_plan(ctx.plan) and plan_step and plan_step.status in {"failed", "blocked"}:
            # 校验保证了前置步骤在前，顺序扫描一次即可阻断所有下游分支。
            blocked = {plan_step.id}
            for step in ctx.plan.steps:
                if step.status == "pending" and blocked.intersection(step.depends_on):
                    step.status = "blocked"
                    blocked.add(step.id)
        observation = ({"task_observation": True, "web_react_observation": tool_call.name == SEARCH_TOOL_NAME,
                        "observed_arguments": {key: value for key, value in tool_call.arguments.items()
                                               if key in {"query", "cursor", "source_id", "source_ids", "target", "targets",
                                                          "source_kind", "attachment_id", "source_revision", "max_blocks", "max_characters"}},
                        "fingerprint": fingerprint, **step_data}
                       if step_data and result.status in {"done", "failed", "blocked"} else {})
        ctx.messages.append(
            AgentMessage(
                role="tool",
                tool_call_id=tool_call.id,
                content=result.message,
                payload={
                    **result.data,
                    **observation,
                    "status": result.status,
                    "tool_name": tool_call.name,
                    "error": result.error.model_dump(mode="json") if result.error else None,
                },
            )
        )
        if tool_call.name == "search_library" and result.data.get("evidence_status") == "empty":
            ctx.messages.append(AgentMessage(
                role="system",
                content=(
                    "本次本地检索未得到相关证据，不能据此回答事实问题或声称整个资料库没有相关内容。"
                    "应调整有意义的查询或使用计划中其他已授权来源；避免仅换措辞重复检索。"
                    "仍无证据时说明具体缺口，只询问真正影响继续执行的信息，不要求重复上传无关资料。"
                ),
            ))

    async def _execute_round_tool(
        self, ctx: RunContext, tool_call: ToolCall, fingerprint: str, round_number: int,
        plan_step: AgentPlanStep | None, step_data: dict[str, Any],
    ) -> ToolResult:
        """执行已通过检查的调用，并按现有顺序更新事件、预算和模型上下文。"""
        if plan_step is not None:
            plan_step.status = "running"
        tool_started_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
        tool_started_clock = self.clock()
        ctx.budget.record_call(tool_call.name)
        progress = ToolEvent(
            round=round_number,
            tool_call_id=tool_call.id,
            tool_name=tool_call.name,
            status="running",
            message=tool_progress_message(tool_call.name, tool_call.arguments),
            data={"arguments": tool_call.arguments, **step_data},
            started_at=tool_started_at,
        )
        await publish(ctx.event_callback, AgentStreamEvent(type="agent_event", event=progress))
        result = await self.execute_tool_with_retry(
            tool_call,
            self._build_tool_context(ctx, tool_call),
            round_number=round_number,
            conversation_id=ctx.conversation_id,
            event_callback=ctx.event_callback,
            events=ctx.events,
            run_id=ctx.run_id,
            fingerprint=fingerprint,
            started_at=tool_started_at,
        )
        result = self._normalize_tool_result(ctx, tool_call, result)
        await self._record_round_tool_result(
            ctx,
            tool_call,
            fingerprint,
            round_number,
            result,
            plan_step=plan_step,
            step_data=step_data,
            started_at=tool_started_at,
            completed_at=datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
            duration_ms=max(0, round((self.clock() - tool_started_clock) * 1000)),
        )
        return result

    async def _guard_repeated_tool_call(
        self,
        ctx: RunContext,
        tool_call: ToolCall,
        *,
        round_number: int,
    ) -> tuple[str, bool, AgentRunResult | None]:
        events = ctx.events
        messages = ctx.messages
        fingerprint = _tool_call_fingerprint(tool_call.name, tool_call.arguments)
        # 文件内容会被同一运行中的写入改变，相同参数的读取或写入是新的操作，不能复用旧回执。
        if tool_call.name in WORKSPACE_TOOLS:
            fingerprint = _tool_call_fingerprint(tool_call.name, {**tool_call.arguments, "call_id": tool_call.id})
            return fingerprint, False, None
        repeated = fingerprint in ctx.completed_tool_calls
        repeat_key = fingerprint
        if tool_call.name == SEARCH_TOOL_NAME:
            query = normalize_query(str(tool_call.arguments.get("query") or ""))
            repeat_key = _tool_call_fingerprint(tool_call.name, {"query": query})
            repeated |= bool(query) and query in _completed_web_queries(messages)
        if not repeated:
            return fingerprint, False, None

        repeat_count = ctx.repeated_tool_calls.get(repeat_key, 0) + 1
        ctx.repeated_tool_calls[repeat_key] = repeat_count
        terminal = repeat_count >= 2
        event = ToolEvent(
            round=round_number,
            tool_call_id=tool_call.id,
            tool_name="agent_loop_guard",
            status="done",
            message=(
                "已停止重复请求，将基于已有结果汇总"
                if terminal
                else "已跳过重复请求，复用已有结果"
            ),
            data={
                "tool_name": tool_call.name,
                "repeat_count": repeat_count,
                "fingerprint": fingerprint,
            },
        )
        events.append(event)
        await publish(
            ctx.event_callback,
            AgentStreamEvent(type="agent_event", event=event),
        )
        messages.append(
            AgentMessage(
                role="tool",
                tool_call_id=tool_call.id,
                content="相同参数的工具调用已在本任务中成功完成，系统未重复执行。",
                payload={
                    "status": "done",
                    "tool_name": tool_call.name,
                    "replayed": True,
                },
            )
        )
        if terminal:
            ctx.budget.state.finalization_reason = "repeated_tool_call"
            return fingerprint, True, None
        messages.append(
            AgentMessage(
                role="system",
                content=(
                    f"{tool_call.name} 使用相同参数的调用已经成功完成。"
                    "不要再次调用它；请推进其他未完成步骤，或在任务已完成时给出最终回答。"
                ),
            )
        )
        return fingerprint, True, None
