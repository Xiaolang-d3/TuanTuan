"""供实时流和运行查询共用的公开生图阶段。"""
from __future__ import annotations

_IMAGE_STAGES = {
    "submitting": (1, "正在提交图片任务"),
    "generating": (2, "图片任务已提交，正在等待成品"),
    "image_ready": (3, "成品已就绪"),
    "reviewing": (4, "正在检查主体、构图和画面文字"),
    "reviewed": (5, "图片检查已完成"),
    "review_unverified": (5, "图片检查未完成"),
    "generation_failed": (5, "图片任务未能交付成品"),
    "delivering": (6, "正在保存回复"),
    "delivered": (7, "回复已保存"),
    "cancelled": (7, "已停止等待或检查图片"),
    "failed": (7, "图片任务未完成"),
}


def image_progress(run_id: str, stage: str) -> dict:
    """构造一个白名单快照。revision 在同一运行内按阶段单调递增。"""
    revision, message = _IMAGE_STAGES[stage]
    return {"version": 1, "run_id": run_id, "stage": stage, "revision": revision, "message": message}


def read_image_progress(run: dict, checkpoint: object) -> dict | None:
    """读取快照，终态以已绑定的助手消息为准。旧运行允许无快照。"""
    if run.get("route_kind") != "image_skill" or not isinstance(checkpoint, dict):
        return None
    stage = checkpoint.get("image_stage")
    if not isinstance(stage, str) or stage not in _IMAGE_STAGES:
        return None
    if run["assistant_message_id"]:
        stage = {"completed": "delivered", "failed": "failed", "cancelled": "cancelled"}.get(run["status"], stage)
    return image_progress(run["run_id"], stage)
