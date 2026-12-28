from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, SecretStr, model_validator

from ..search_options import WebSearchOptions


class ToolDefinition(BaseModel):
    name: str = Field(min_length=1)
    description: str = Field(min_length=1)
    input_schema: dict[str, Any]
    output_schema: dict[str, Any] = Field(
        default_factory=lambda: {"type": "object", "additionalProperties": True}
    )


class ToolCall(BaseModel):
    id: str = Field(min_length=1)
    name: str = Field(min_length=1)
    arguments: dict[str, Any] = Field(default_factory=dict)


class ToolError(BaseModel):
    code: str
    message: str
    retryable: bool = False


class ToolResult(BaseModel):
    ok: bool
    status: Literal["done", "failed", "waiting_approval", "blocked"]
    data: dict[str, Any] = Field(default_factory=dict)
    message: str
    error: ToolError | None = None


class AgentMessage(BaseModel):
    """运行时消息。记忆 ID 仅供本地统计，不进入模型请求和快照。"""

    memory_ids: list[int] = Field(default_factory=list, exclude=True)
    role: Literal["system", "user", "assistant", "tool"]
    content: str = ""
    tool_call_id: str | None = None
    payload: dict[str, Any] = Field(default_factory=dict)


class ModelUsage(BaseModel):
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0


class ModelRequest(BaseModel):
    messages: list[AgentMessage]
    tools: list[ToolDefinition] = Field(default_factory=list)
    tool_choice: Literal["auto", "required", "none"] = "auto"
    parameters: dict[str, float | int] = Field(default_factory=dict)
    image_generation: bool = False
    # Explicit workspace choice only; None preserves the minimal Images API request.
    image_size: Literal["1024x1024", "1536x1024", "1024x1536"] | None = None
    # Optional per-profile reasoning effort for providers that support it.
    reasoning_effort: Literal["low", "medium", "high"] | None = None
    # Structured output (OpenAI ``response_format`` shape, e.g. json_schema);
    # translated per protocol by the model layer.
    response_format: dict[str, Any] | None = None
    # Mark the static system prompt cacheable where the protocol needs an
    # explicit marker (Anthropic); other providers cache automatically.
    prompt_cache: bool = True
    # 稳定会话/运行缓存键，用于支持 OpenAI 协议的前缀缓存路由，不含敏感内容。
    prompt_cache_key: str | None = Field(default=None, exclude_if=lambda value: value is None)
    # Budgeted workflows reserve each network attempt before dispatch.
    allow_option_fallback: bool = True
    # 内部阶段（如 classify/plan）可跳过长聊天系统提示词以降低首字延迟。
    include_chat_system_prompt: bool = Field(default=True, exclude_if=lambda value: value)


class ModelImageOutput(BaseModel):
    item_id: str
    # Binary results are transient, never part of a checkpoint, log or SSE payload.
    base64_data: SecretStr = Field(exclude=True, repr=False)


class ModelResponse(BaseModel):
    content: str = ""
    tool_calls: list[ToolCall] = Field(default_factory=list)
    usage: ModelUsage | None = None
    provider_metadata: dict[str, Any] = Field(default_factory=dict)
    images: list[ModelImageOutput] = Field(default_factory=list, exclude=True, repr=False)
    output_blocks: list[dict[str, Any]] = Field(default_factory=list)


class ModelStreamEvent(BaseModel):
    type: Literal["text_delta", "reasoning_delta", "completed", "image_progress"]
    delta: str = ""
    response: ModelResponse | None = None


class ToolEvent(BaseModel):
    round: int
    tool_call_id: str
    tool_name: str
    status: str
    message: str
    data: dict[str, Any] = Field(default_factory=dict)
    started_at: str | None = None
    completed_at: str | None = None
    duration_ms: int | None = Field(default=None, ge=0)


class AgentPlanStep(BaseModel):
    """计划中的执行步骤，criterion_id 对应冻结的证据条件。"""

    criterion_id: str = Field(default="", exclude_if=lambda value: not value)
    id: str = Field(min_length=1)
    title: str = Field(min_length=1)
    tool_name: str = Field(min_length=1)
    risk: Literal[
        "read_only", "derived_analysis", "local_pending_write",
        "confirmed_local_write", "external_read",
        # Legacy values stay valid for persisted operation records.
        "analysis", "local_write", "user_input",
    ]
    status: Literal["pending", "running", "done", "failed", "blocked"] = "pending"
    expected_result: str = Field(default="", max_length=240, exclude_if=lambda value: not value)
    depends_on: list[str] = Field(default_factory=list, max_length=6, exclude_if=lambda value: not value)
    search_query: str = Field(default="", max_length=500, exclude_if=lambda value: not value)


class AgentPlan(BaseModel):
    """当前目标及其有序步骤，修订号独立于用户契约版本。"""

    revision: int = Field(default=0, ge=0, exclude_if=lambda value: not value)
    strategy: Literal["", "standard", "adaptive"] = Field(default="", exclude_if=lambda value: not value)
    goal: str = Field(min_length=1)
    route: str = Field(min_length=1)
    steps: list[AgentPlanStep] = Field(default_factory=list)
    requires_confirmation: bool = False
    expected_output: str = Field(default="", max_length=500)
    success_criteria: list[str] = Field(default_factory=list, max_length=6)
    review_web_evidence: bool = False
    review_task_evidence: bool = Field(default=False, exclude_if=lambda value: not value)


class ClarificationOption(BaseModel):
    id: str = ""
    label: str = ""
    send: str = ""


class AgentClarification(BaseModel):
    question: str = ""
    options: list[ClarificationOption] = Field(default_factory=list)
    allow_custom: bool = True


class PendingToolApproval(BaseModel):
    """A held tool call waiting for one explicit user confirmation."""

    tool_name: str = Field(min_length=1)
    tool_call_id: str = ""
    fingerprint: str = Field(min_length=1)
    title: str = ""
    summary: str = ""


class ExecutionBudgetState(BaseModel):
    """跨暂停与重连保留的逻辑调用、修订和进展计数。"""

    revision_attempts: int = Field(default=0, ge=0, exclude_if=lambda value: not value)
    stalled_reviews: int = Field(default=0, ge=0, exclude_if=lambda value: not value)
    last_gap: str = Field(default="", exclude_if=lambda value: not value)
    revision_gap: str = Field(default="", exclude_if=lambda value: not value)
    tool_calls: int = Field(default=0, ge=0)
    web_search_calls: int = Field(default=0, ge=0)
    searches_without_progress: int = Field(default=0, ge=0)
    web_evidence: dict[str, list[str]] = Field(default_factory=dict)
    active_seconds: float = Field(default=0, ge=0)
    finalization_reason: str = ""


class BriefDeliveryState(BaseModel):
    """保存联网简报的一次修正及其恢复所需信息。"""

    request: str
    repair: Literal["", "body", "requirements", "citations", "evidence", "tools"] = ""
    reason: str = ""
    draft: str = ""
    search_attempted: bool = False
    pending_search: ToolCall | None = None


class CompletionCriterion(BaseModel):
    """可独立验证的必需工具、证据或交付条件。"""

    id: str
    kind: Literal["tool", "evidence", "draft", "presentation", "file", "offline", "attachments", "image"]
    requirement: str
    # 仅 image 条件使用：用户要求的成品数量。
    quantity: int = Field(default=1, ge=1)


class TaskContract(BaseModel):
    """当前任务的用户原话及验收条件，随检查点保存。"""

    model_config = {"frozen": True, "extra": "forbid"}
    objective: str = Field(min_length=1)
    clarifications: tuple[str, ...] = ()
    version: int = Field(default=1, ge=1)
    offline: bool = False
    offline_after_round: int = Field(default=0, ge=0)
    attachment_scope: tuple[tuple[str, str], ...] | None = None
    criteria: tuple[CompletionCriterion, ...] = ()
    declined: tuple[CompletionCriterion, ...] = ()

    @property
    def request(self) -> str:
        """按时间顺序提供目标和有效澄清，保留用户逐字要求。"""
        return "\n".join((self.objective, *self.clarifications))


class VerificationResult(BaseModel):
    """单项验收结果及可追溯到执行记录的依据。"""

    criterion_id: str
    status: Literal["pending", "satisfied", "unsatisfied", "unverifiable"]
    method: str
    reason: str = ""
    references: tuple[str, ...] = ()


class AgentRunSnapshot(BaseModel):
    """运行检查点，首个动作与其步骤一并保存，后续动作由复核事件携带。"""

    task_step_id: str = Field(default="", exclude_if=lambda value: not value)
    contract: TaskContract | None = Field(default=None, exclude_if=lambda value: value is None)
    skill_catalog: list[dict[str, Any]] = Field(default_factory=list)
    skill_binding: dict[str, Any] | None = None
    # Internal immutable identity only. Credentials are resolved from versioned storage.
    model_selection: dict[str, Any] = Field(default_factory=dict)
    web_search_options: WebSearchOptions | None = None
    resume_mode: Literal["waiting_user", "checkpoint"] = "waiting_user"
    route_kind: str
    needs_plan: bool
    allowed_tools: list[str] = Field(default_factory=list)
    library_read_allowed: bool | None = None
    required_tools: list[str] = Field(default_factory=list)
    plan: AgentPlan | None = None
    messages: list[AgentMessage] = Field(default_factory=list)
    replan_used: bool = False
    citation_retry_used: bool = False
    citation_draft: str = ""
    citation_sources: list[dict[str, Any]] = Field(default_factory=list)
    citation_allowed_urls: list[str] = Field(default_factory=list)
    verify_web_claims: bool = False
    expects_draft: bool = False
    delivery_retry_used: bool = False
    brief_delivery: BriefDeliveryState | None = Field(default=None, exclude_if=lambda value: value is None)
    web_evidence_checks: list[ToolEvent] = Field(default_factory=list, exclude_if=lambda value: not value)
    task_review_events: list[ToolEvent] = Field(default_factory=list, exclude_if=lambda value: not value)
    task_initial_call: ToolCall | None = Field(default=None, exclude_if=lambda value: value is None)
    degraded_tools: dict[str, ToolError] = Field(default_factory=dict)
    rounds_used: int = 0
    clarification: AgentClarification | None = None
    completed_tools: list[str] = Field(default_factory=list)
    completed_tool_calls: list[str] = Field(default_factory=list)
    repeated_tool_calls: dict[str, int] = Field(default_factory=dict)
    execution_budget: ExecutionBudgetState | None = None
    approved_search_queries: list[str] = Field(default_factory=list)
    pending_search_queries: list[str] = Field(default_factory=list)
    approved_tool_fingerprints: list[str] = Field(default_factory=list)
    pending_tool_approval: PendingToolApproval | None = None
    requires_query_approval: bool = False
    # Internal binding to a single request in a live DSH process, not an RPC ID.
    dsh_wait_token: str | None = Field(default=None, exclude_if=lambda value: value is None)


class AnswerContext(BaseModel):
    """记录最后一次成功执行调用的用量和保留内容。breakdown 按请求文本字符数分组。"""

    input_tokens: int | None
    context_limit: int | None
    history_count: int
    memory_ids: list[int]
    breakdown: dict[str, int] | None = None


class AgentRunResult(BaseModel):
    """对话执行结果，未调用模型的任务没有上下文统计。"""

    answer_context: AnswerContext | None = None
    attachment_readings: list[dict[str, str | int | bool]] = Field(default_factory=list)
    content: str
    provider: str
    platform: str
    rounds: int
    model_selection: dict[str, Any] = Field(default_factory=dict)
    evidence: list[dict[str, Any]] = Field(default_factory=list)
    citations: list[dict[str, Any]] = Field(default_factory=list)
    assets: list[dict[str, Any]] = Field(default_factory=list)
    output_blocks: list[dict[str, Any]] = Field(default_factory=list)
    image_generation_prompt: str | None = None
    status: Literal["done", "failed", "waiting_user", "cancelled"] = "done"
    error: ToolError | None = None
    events: list[ToolEvent] = Field(default_factory=list)
    plan: AgentPlan | None = None
    snapshot: AgentRunSnapshot | None = None
    stop_reason: str = ""
    started_at: str | None = None
    completed_at: str | None = None
    duration_ms: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def infer_stop_reason(self) -> "AgentRunResult":
        """Keep every terminal result machine-readable without duplicating status logic."""
        if self.stop_reason:
            return self
        if self.status == "done":
            self.stop_reason = "completed"
        elif self.status == "waiting_user":
            self.stop_reason = "waiting_user"
        elif self.status == "cancelled":
            self.stop_reason = "cancelled"
        elif self.error is not None:
            self.stop_reason = self.error.code
        else:
            self.stop_reason = "failed"
        return self


class AgentStreamEvent(BaseModel):
    type: Literal[
        "run_started",
        "text_reset",
        "text_delta",
        "reasoning_delta",
        "agent_event",
        "waiting_user",
        "completed",
        "cancelled",
        "error",
    ]
    delta: str = ""
    event: ToolEvent | None = None
    result: AgentRunResult | None = None
