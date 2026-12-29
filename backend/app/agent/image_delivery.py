"""图片交付核验：只依据服务端落库的任务、资源和文件回执，不采信模型的文字说明。"""
from __future__ import annotations

from ..domain.agent import CompletionCriterion, ToolEvent, VerificationResult

# 失败码与面向用户的说明一一对应；调用方按失败码选择补救，而不是统一提示“请重试”。
IMAGE_DELIVERY_MESSAGES = {
    "image_missing": "没有任何图片成品回执。",
    "image_asset_missing": "图片回执指向的成品不存在。",
    "image_asset_foreign": "图片成品不属于当前对话。",
    "image_file_unavailable": "图片成品文件无法读取。",
    "image_quantity_short": "要求 {quantity} 张图片，已核对 {count} 张，还缺 {missing} 张。",
    "image_unbound": "图片成品尚未关联到本次回复。",
}


def verify_image(
    criterion: CompletionCriterion, events: list[ToolEvent], conversation_id: int | None, *, db_path=None,
) -> VerificationResult:
    """按每次图片调用的最新状态汇总当前对话内可核对的成品与剩余缺口。"""
    latest = {event.tool_call_id: event for event in events if event.tool_name == "image_generation"}
    if not latest:
        return VerificationResult(criterion_id=criterion.id, status='unsatisfied', method='image_receipt',
                                  reason=f'未收到 {criterion.quantity} 张图片的生成回执。请在“生图与改图”技能中确认后提交。')
    if conversation_id is None:
        return VerificationResult(criterion_id=criterion.id, status="unverifiable", method="image_receipt",
                                  reason="没有可核对的对话")
    ids = [asset_id for event in latest.values() if event.status == "done"
           for asset_id in event.data.get("asset_ids", ())]
    result, code = verify_image_delivery(conversation_id, ids, quantity=criterion.quantity, criterion_id=criterion.id,
                                         db_path=db_path)
    if code not in {"image_missing", "image_quantity_short"}:
        return result
    # 正在提交和已受理共用 running，不能仅凭进度事件断言已提交。
    if any(event.status == "running" for event in latest.values()):
        progress = f"已核对 {len(result.references)} 张，" if result.references else ""
        return result.model_copy(update={"status": "pending", "reason": progress + "图片任务仍在处理中。"})
    if result.references:
        return result
    reason = {
        "waiting_approval": "图片生成尚待授权，未提交。",
        "failed": "图片生成失败。",
        "cancelled": "图片生成已取消。",
        "blocked": "图片生成已被阻止。",
    }.get(next(reversed(latest.values())).status, result.reason)
    return result.model_copy(update={"reason": reason})


def verify_image_delivery(
    conversation_id: int,
    asset_ids: list[str] | tuple[str, ...],
    *,
    quantity: int = 1,
    message_id: int | None = None,
    criterion_id: str = "image",
    db_path=None,
) -> tuple[VerificationResult, str]:
    """核对成品是否存在、属于当前对话、文件可读、数量足够，以及（给出回复编号时）已关联到该回复。

    返回验证结果和失败码；成功时失败码为空字符串。
    """
    from ..chat.image_assets import asset_file
    from ..db import connect

    ids = tuple(dict.fromkeys(asset_ids))

    if not ids:
        return VerificationResult(criterion_id=criterion_id, status="unsatisfied", method="image_receipt",
                                  reason=IMAGE_DELIVERY_MESSAGES["image_missing"]), "image_missing"
    with connect(db_path) as conn:
        rows = {row["id"]: row for row in conn.execute(
            f"SELECT id,conversation_id,message_id FROM chat_image_assets WHERE id IN ({','.join('?' for _ in ids)})", ids)}
    # 混合回执中的无效编号不得进入公开引用，已通过核对的成品仍可单独交付。
    references = []
    code = ""
    for asset_id in ids:
        row = rows.get(asset_id)
        if row is None:
            code = code or "image_asset_missing"
            continue
        if row["conversation_id"] != conversation_id:
            code = code or "image_asset_foreign"
            continue
        if message_id is not None and row["message_id"] != message_id:
            code = code or "image_unbound"
            continue
        try:
            asset_file(asset_id, db_path)
        except ValueError:
            code = code or "image_file_unavailable"
            continue
        references.append(asset_id)
    if len(references) < quantity:
        code = code or "image_quantity_short"
    reason = IMAGE_DELIVERY_MESSAGES.get(code, "").format(
        quantity=quantity, count=len(references), missing=quantity - len(references),
    )
    return VerificationResult(criterion_id=criterion_id, status="unsatisfied" if code else "satisfied",
                              method="image_receipt", reason=reason, references=tuple(references)), code
