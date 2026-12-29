"""演示文稿交付只认可当前任务创建的作业和可读取的产物。"""
from __future__ import annotations

from ..domain import AgentMessage
from ..domain.agent import CompletionCriterion, TaskContract, VerificationResult


def requires_summary(contract: TaskContract | None) -> bool:
    """判断当前演示任务是否还需交付摘要正文。"""
    return bool(contract and any(item.id == 'ppt-summary' for item in contract.criteria))


def reviewed_summary(contract: TaskContract | None, messages: list[AgentMessage]) -> str:
    """只读取当前任务与契约版本对应的已审摘要。"""
    if not requires_summary(contract):
        return ''
    for message in reversed(messages):
        if message.payload.get('task_user_turn'):
            break
        if message.role == 'assistant' and message.payload.get('summary_version') == contract.version:
            return message.content
    return ''


def verify_presentation(criterion: CompletionCriterion, messages: list[AgentMessage],
                        conversation_id: int | None) -> VerificationResult:
    """按创建回执关联后续进度，核对对话归属和 PPTX 版本。"""
    from ..artifacts.service import ArtifactService
    from ..extensions.contracts import ExtensionContext
    from ..jobs.repository import JobNotFound
    from ..presentations.service import presentation_service

    start = next((index for index in reversed(range(len(messages)))
                  if messages[index].payload.get('task_user_turn')), 0)
    receipts = [m.payload for m in messages[start:] if m.role == 'tool' and m.payload.get('status') == 'done'
                and isinstance(m.payload.get('job'), dict)]
    created = next((r['job'] for r in receipts if r.get('tool_name') == 'create_presentation'), {})
    job_id = created.get('id')
    if not job_id or created.get('conversation_id', conversation_id) != conversation_id:
        return VerificationResult(criterion_id=criterion.id, status='unsatisfied', method='receipt',
                                  reason='本轮尚无可核对的演示文稿提交回执')
    job = next((r['job'] for r in reversed(receipts) if r.get('tool_name') == 'get_presentation'
                and r['job'].get('id') == job_id), created)
    # 检查点里的排队状态可能已过时。恢复时从当前对话重新读取同一作业。
    if conversation_id is not None:
        try:
            context = ExtensionContext.current().model_copy(update={'conversation_id': conversation_id})
            job = presentation_service.get(job_id, context)
        except (OSError, ValueError, JobNotFound):
            return VerificationResult(criterion_id=criterion.id, status='unsatisfied', method='receipt',
                                      reason='无法核对当前对话的演示文稿作业')
    if job.get('status') not in {'failed', 'cancelled', 'succeeded'}:
        return VerificationResult(criterion_id=criterion.id, status='pending', method='receipt', references=(job_id,),
                                  reason='演示文稿任务已提交，文件仍由后台任务处理')
    if job.get('status') == 'succeeded' and conversation_id is not None:
        service = ArtifactService()
        try:
            for artifact in service.list_for_job(job_id, context):
                if artifact['filename'].lower().endswith('.pptx'):
                    service.resolve(artifact['id'], artifact['version'], context)
                    return VerificationResult(criterion_id=criterion.id, status='satisfied', method='artifact_digest',
                                              references=(f"{artifact['id']}:{artifact['version']}",))
        except (OSError, ValueError, JobNotFound):
            return VerificationResult(criterion_id=criterion.id, status='unsatisfied', method='artifact_digest',
                                      reason='无法核对当前对话的 PPTX 文件及完整性')
    reason = {'failed': '演示文稿制作失败。', 'cancelled': '演示文稿任务已取消。'}.get(
        job.get('status'), '演示文稿任务已结束，未交付可核对的 PPTX 文件')
    return VerificationResult(criterion_id=criterion.id, status='unsatisfied', method='receipt', references=(job_id,),
                              reason=reason)
