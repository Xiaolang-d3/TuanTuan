from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Literal

from ..domain import AgentMessage, AgentPlan, ToolEvent
from ..domain.agent import CompletionCriterion, TaskContract, VerificationResult
from ..tooling import TOOL_SPECS, ToolSpec
from .capability_resolver import TaskRoute, capability_group
from .orchestration import required_tools_for_route


@dataclass(frozen=True)
class CompletionValidation:
    """Result of checking whether a run may return a final answer."""

    complete: bool
    missing_tools: tuple[str, ...] = ()

    @property
    def tool_choice(self) -> str:
        return "auto" if self.complete else "required"

    def repair_prompt(self) -> str:
        missing = "、".join(self.missing_tools)
        return (
            "当前任务还没有完成，不能返回最终回答。"
            f"必须先成功调用这些必要工具：{missing}。"
            "请现在调用一个尚未完成的必要工具；不要解释工具限制，"
            "不要向用户声称任务已经完成。"
        )


def _group_for(tool_name: str, specs: dict[str, ToolSpec]) -> str:
    spec = specs.get(tool_name)
    return capability_group(spec) if spec is not None else tool_name


def validate_completion(
    route: TaskRoute,
    events: list[ToolEvent],
    plan: AgentPlan | None = None,
    completed_tools: set[str] | None = None,
    tool_specs: dict[str, ToolSpec] | None = None,
) -> CompletionValidation:
    """Use successful events and persisted plan state as completion evidence.

    A required capability can be satisfied by any tool from the same
    capability group (read or search over the private library), so the runtime
    does not force both read paths to run when the plan only needed one.
    """

    specs = tool_specs or TOOL_SPECS
    required = required_tools_for_route(route, specs)
    completed = {
        event.tool_name
        for event in events
        if event.status == "done"
    }
    completed.update(completed_tools or ())
    if plan is not None:
        completed.update(
            step.tool_name for step in plan.steps if step.status == "done"
        )
    completed_groups = {_group_for(name, specs) for name in completed}
    missing = tuple(
        name
        for name in required
        if name not in completed and _group_for(name, specs) not in completed_groups
    )
    return CompletionValidation(complete=not missing, missing_tools=missing)


def contract_criteria(
    route: TaskRoute, plan: AgentPlan | None, tool_specs: dict[str, ToolSpec], *,
    request: str, offline: bool, draft: bool, presentation: bool, image: int = 0,
) -> tuple[CompletionCriterion, ...]:
    """冻结服务端能力义务及现有规划阶段提出的证据检查点。"""
    criteria = [CompletionCriterion(id=f"tool:{name}", kind="tool", requirement=name)
                for name in required_tools_for_route(route, tool_specs)]
    if offline:
        criteria.append(CompletionCriterion(id="offline", kind="offline", requirement="仅使用获准本地资料"))
    if plan and (plan.review_task_evidence or plan.review_web_evidence):
        criteria.extend(CompletionCriterion(id=f"evidence:{index}", kind="evidence", requirement=text)
                        for index, text in enumerate(plan.success_criteria, 1))
    if draft and not presentation:
        criteria.append(CompletionCriterion(id="draft", kind="draft", requirement="实际草稿"))
    if presentation:
        criteria.append(CompletionCriterion(id="pptx", kind="presentation", requirement="可访问的 PPTX 文件"))
    if image:
        # 用户要图片时，复述提示词的文字不能替代成品；只要提示词的任务不会走到这里。
        criteria.append(CompletionCriterion(id="image", kind="image", requirement="可访问的图片成品", quantity=image))
    # 普通聊天没有通用文件发布工具。显式文件要求不能由正文替代。
    if not presentation and any(
        not re.search(r"如何|怎么|怎样|方法|步骤", clause)
        and re.search(r"(?:生成|导出|交付|保存为|制作|提供|输出)[^。！？\n]{0,40}(?:docx|pdf|xlsx|pptx)(?![a-z0-9_])", clause, re.I)
        for clause in re.split(r"[。！？\n，；]", request)
    ):
        criteria.append(CompletionCriterion(id="file", kind="file", requirement="用户明确要求的文件"))
    return tuple(criteria)


def verify_contract(
    contract: TaskContract, events: list[ToolEvent], messages: list[AgentMessage],
    completed_tools: set[str], tool_specs: dict[str, ToolSpec], *, conversation_id: int | None = None,
) -> tuple[VerificationResult, ...]:
    """根据已记录的工具回执、任务状态和复核结果验证契约。"""
    results = []
    done = {event.tool_name: event.tool_call_id for event in events if event.status == "done"}
    done.update({name: done.get(name, "") for name in completed_tools})
    evidence = next((event for event in reversed(events) if event.tool_name in {"task_evidence_check", "web_evidence_check"}), None)
    evidence_delivery = next((event for event in reversed(events) if event.tool_name == "agent_delivery_review"), None)
    draft = next((event for event in reversed(events) if event.tool_name == "delivery_validator"), None)
    jobs = [message.payload["job"] for message in messages if message.role == "tool"
            and message.payload.get("tool_name") in {"create_presentation", "get_presentation"}
            and message.payload.get("status") == "done" and isinstance(message.payload.get("job"), dict)]
    created = next((message.payload["job"] for message in messages if message.role == "tool"
                    and message.payload.get("tool_name") == "create_presentation"
                    and message.payload.get("status") == "done" and isinstance(message.payload.get("job"), dict)), {})
    job = next((item for item in reversed(jobs) if created.get("id") and item.get("id") == created["id"]), {})
    for criterion in contract.criteria:
        method = "receipt"
        references: tuple[str, ...] = ()
        status: Literal["pending", "satisfied", "unsatisfied", "unverifiable"] = "unsatisfied"
        reason = criterion.requirement
        if criterion.kind == "tool":
            names = [name for name in done if _group_for(name, tool_specs) == _group_for(criterion.requirement, tool_specs)]
            if names:
                status = "satisfied"
                references = tuple(done[name] for name in names if done[name])
        elif criterion.kind == "offline":
            method = "egress_policy"
            searched = any(event.tool_name == "search_public_web" and event.round > contract.offline_after_round
                           and event.status in {"done", "failed"} for event in events)
            status = "unsatisfied" if searched or (not contract.offline_after_round and "search_public_web" in done) else "satisfied"
        elif criterion.kind == "attachments":
            method = "authorized_source"
            required = set(contract.attachment_scope or ())
            covered = {card['citation_id']: (card.get('attachment_id'), card.get('source_revision'))
                       for message in messages if message.role == 'user' or (
                           message.role == 'tool' and message.payload.get('status') == 'done')
                       for card in message.payload.get('evidence', ()) if isinstance(card, dict)
                       and (card.get('attachment_id'), card.get('source_revision')) in required
                       and card.get('citation_id') and card.get('excerpt')}
            references = tuple(covered)
            status = 'satisfied' if required and required == set(covered.values()) else 'unverifiable'
        elif criterion.kind == "evidence":
            method = "evidence_review"
            key = criterion.id.removeprefix("evidence:")
            support = evidence.data.get("support", {}) if evidence else {}
            references = tuple(support.get(key, support.get(int(key), ())))
            status = "satisfied" if references and evidence_delivery and evidence_delivery.status == "done" else "unverifiable"
        elif criterion.kind == "draft":
            method = "delivery_review"
            status = "satisfied" if draft and draft.status == "done" else "unverifiable"
        elif criterion.kind == "presentation":
            if job.get("status") == "succeeded":
                from ..artifacts.service import ArtifactService
                from ..extensions.contracts import ExtensionContext
                from ..presentations.service import presentation_service

                service = ArtifactService()
                try:
                    context = ExtensionContext.current().model_copy(update={"conversation_id": conversation_id})
                    presentation_service.get(job["id"], context)
                    for artifact in service.list_for_job(job["id"], context):
                        if not artifact["filename"].lower().endswith(".pptx"):
                            continue
                        service.resolve(artifact["id"], artifact["version"], context)
                        status, method = "satisfied", "artifact_digest"
                        references = (f"{artifact['id']}:{artifact['version']}",)
                        break
                except (OSError, ValueError):
                    reason = "已结束的任务没有可读取并通过完整性校验的 PPTX 文件"
            elif job and job.get("status") not in {"failed", "cancelled", "succeeded"}:
                status, reason = "pending", "演示文稿任务已提交，文件仍由后台任务处理"
            if job and not references:
                references = (job["id"],)
        elif criterion.kind == "image":
            from .image_delivery import verify_image_delivery

            method = "image_receipt"
            asset_ids = tuple(dict.fromkeys(
                asset_id for event in events if event.tool_name == "image_generation" and event.status == "done"
                for asset_id in event.data.get("asset_ids", ())))
            if conversation_id is None:
                status, reason = "unverifiable", "没有可核对的对话"
            elif not asset_ids and any(event.tool_name == "image_generation" and event.status == "running" for event in events):
                status, reason = "pending", "图片任务已提交，成品仍在后台生成"
            else:
                checked, _ = verify_image_delivery(conversation_id, asset_ids, quantity=criterion.quantity, criterion_id=criterion.id)
                status, reason, references = checked.status, checked.reason, checked.references
        else:
            status, reason = "unverifiable", "本轮没有可核对的文件发布回执"
        results.append(VerificationResult(criterion_id=criterion.id, status=status, method=method,
                                          reason="" if status == "satisfied" else reason, references=references))
    return tuple(results)
