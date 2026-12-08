from __future__ import annotations

import hashlib

from pydantic import BaseModel, ConfigDict, Field

from ..domain import ToolDefinition, ToolError, ToolResult
from ..extensions.contracts import ExtensionContext
from ..jobs.repository import JobConflict, JobNotFound
from ..presentations import quick_service
from ..presentations.contracts import PresentationOptions, PresentationRequest
from ..presentations.service import PresentationUnavailable, presentation_service, public_presentation
from ..tooling import ToolSpec
from .base import ToolContext

_MAX_TOPIC = 8000


class CreatePresentationArguments(BaseModel):
    model_config = ConfigDict(extra="forbid")

    topic: str = Field(min_length=1, max_length=_MAX_TOPIC)
    page_count: int | None = Field(default=None, ge=1, le=20)


class GetPresentationArguments(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: str = Field(pattern=r"^[a-f0-9]{32}$")


def _context(context: ToolContext) -> ExtensionContext | None:
    if context.conversation_id is None:
        return None
    from ..workspace import current_user_id

    user_id = current_user_id()
    if user_id is None:
        return None
    return ExtensionContext(user_id=user_id, conversation_id=context.conversation_id, run_id=context.agent_run_id)


class CreatePresentationTool:
    arguments_model = CreatePresentationArguments
    spec = ToolSpec(name="create_presentation", title="制作演示文稿", risk="local_pending_write", capabilities=frozenset({"presentation.create"}))

    def __init__(self) -> None:
        self.definition = ToolDefinition(
            name="create_presentation",
            description=(
                "为当前对话创建一个 PPT 后台制作任务。主题明确时直接调用，并保留用户给出的用途和受众。"
                "快捷制作支持 3–10 页，本地确认流程支持 1–20 页。只有用户指定页数时才填写 page_count。"
                "任务进度由聊天中的 PPT 任务卡展示，本工具只返回任务信息。"
            ),
            input_schema=self.arguments_model.model_json_schema(),
        )

    async def execute(self, arguments: dict, context: ToolContext) -> ToolResult:
        parsed = self.arguments_model.model_validate(arguments)
        extension = _context(context)
        if extension is None:
            return ToolResult(
                ok=False,
                status="failed",
                message="制作演示文稿需要明确的对话与用户工作区。",
                error=ToolError(code="presentation_context_missing", message="缺少对话上下文", retryable=False),
            )
        topic = (context.user_content if context.attachment_scope is not None else parsed.topic).strip()
        if not topic:
            return ToolResult(
                ok=False,
                status="failed",
                message="请先确定演示主题。",
                error=ToolError(code="presentation_topic_missing", message="演示主题不能为空", retryable=True),
            )
        quick = quick_service.uses_composer()
        page_count = parsed.page_count if quick else parsed.page_count or 8
        key = hashlib.sha256(
            f"{context.agent_run_id or ''}\n{extension.conversation_id}\n{topic}\n{page_count}".encode()
        ).hexdigest()
        try:
            source_versions = dict(context.attachment_scope) if context.attachment_scope is not None else None
            if source_versions is not None and (not quick or not source_versions):
                raise ValueError("仅基于附件制作需要可读取的任务附件和支持附件的 PPT 工作流。")
            if quick:
                # 同一次聊天运行只提交一个任务，重连后的同一请求复用原任务。
                if context.agent_run_id:
                    key = hashlib.sha256(f"quick-ppt\n{extension.conversation_id}\n{context.agent_run_id}".encode()).hexdigest()
                if page_count is not None and not 3 <= page_count <= 10:
                    raise ValueError("快捷 PPT 支持 3–10 页，请调整页数后重试。")
                job = await quick_service.create(
                    quick_service.QuickInput(topic=topic, conversation_id=extension.conversation_id,
                                            attachment_ids=list(source_versions if source_versions is not None else context.document_attachment_ids),
                                            idempotency_key=key, page_count=page_count),
                    extension, service=presentation_service, source_versions=source_versions,
                )
            else:
                job = presentation_service.create(PresentationRequest(
                    topic=topic, conversation_id=extension.conversation_id,
                    options=PresentationOptions(page_count=page_count),
                ), extension, key)
        except PresentationUnavailable as error:
            return ToolResult(
                ok=False,
                status="failed",
                message=str(error),
                error=ToolError(code=error.code, message=str(error), retryable=False),
            )
        except (JobConflict, JobNotFound, ValueError) as error:
            return ToolResult(
                ok=False,
                status="failed",
                message=str(error),
                error=ToolError(code="presentation_create_failed", message=str(error), retryable=False),
            )
        started = public_presentation(job)
        return ToolResult(
            ok=True,
            status="done",
            message="演示文稿任务已提交，任务卡会显示进度及文件。需要时可查询任务状态。" if quick else
                    f"已开始制作演示文稿《{topic}》，共 {page_count} 页。任务卡会自动显示进度；需要时可查询任务状态。",
            data={"job": started},
        )


class GetPresentationTool:
    arguments_model = GetPresentationArguments
    spec = ToolSpec(name="get_presentation", title="查看演示文稿任务", risk="read_only", capabilities=frozenset({"presentation.read"}))

    def __init__(self) -> None:
        self.definition = ToolDefinition(
            name="get_presentation",
            description="读取当前对话中某个 PPT 制作任务的最新状态、阶段与交付文件。",
            input_schema=self.arguments_model.model_json_schema(),
        )

    async def execute(self, arguments: dict, context: ToolContext) -> ToolResult:
        parsed = self.arguments_model.model_validate(arguments)
        extension = _context(context)
        if extension is None:
            return ToolResult(
                ok=False,
                status="failed",
                message="读取演示文稿任务需要明确的对话与用户工作区。",
                error=ToolError(code="presentation_context_missing", message="缺少对话上下文", retryable=False),
            )
        try:
            job = presentation_service.get(parsed.job_id, extension)
        except (JobNotFound, PresentationUnavailable) as error:
            return ToolResult(
                ok=False,
                status="failed",
                message=str(error),
                error=ToolError(code="presentation_not_found", message=str(error), retryable=False),
            )
        return ToolResult(ok=True, status="done", message=f"任务当前状态：{job.get('status', 'unknown')}。", data={"job": public_presentation(job)})
