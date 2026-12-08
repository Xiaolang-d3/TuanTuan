"""图片交付核验：只依据服务端落库的任务、资源和文件回执，不采信模型的文字说明。"""
from __future__ import annotations

from ..domain.agent import VerificationResult

# 失败码与面向用户的说明一一对应；调用方按失败码选择补救，而不是统一提示“请重试”。
IMAGE_DELIVERY_MESSAGES = {
    "image_missing": "没有任何图片成品回执。",
    "image_asset_missing": "图片回执指向的成品不存在。",
    "image_asset_foreign": "图片成品不属于当前对话。",
    "image_file_unavailable": "图片成品文件无法读取。",
    "image_quantity_short": "图片数量少于要求。",
    "image_unbound": "图片成品尚未关联到本次回复。",
}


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

    def outcome(code: str) -> tuple[VerificationResult, str]:
        if not code:
            return VerificationResult(criterion_id=criterion_id, status="satisfied", method="image_receipt", references=ids), ""
        return VerificationResult(criterion_id=criterion_id, status="unsatisfied", method="image_receipt",
                                  reason=IMAGE_DELIVERY_MESSAGES[code], references=ids), code

    if not ids:
        return outcome("image_missing")
    with connect(db_path) as conn:
        rows = {row["id"]: row for row in conn.execute(
            f"SELECT id,conversation_id,message_id FROM chat_image_assets WHERE id IN ({','.join('?' for _ in ids)})", ids)}
    if len(rows) < len(ids):
        return outcome("image_asset_missing")
    if any(row["conversation_id"] != conversation_id for row in rows.values()):
        return outcome("image_asset_foreign")
    for asset_id in ids:
        try:
            asset_file(asset_id, db_path)
        except ValueError:
            return outcome("image_file_unavailable")
    if len(ids) < quantity:
        return outcome("image_quantity_short")
    if message_id is not None and any(row["message_id"] != message_id for row in rows.values()):
        return outcome("image_unbound")
    return outcome("")
