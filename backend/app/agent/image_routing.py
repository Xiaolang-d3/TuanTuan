"""图片请求的路由决策。

意图（用户要什么）、能力（服务能否做）、授权（是否允许产生付费调用）和执行（交给谁做）是四个独立问题。
本模块只做决策，不发起任何调用；真正的提交由现有图片执行器完成，因此不存在第二套生图系统。
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

ImageOperation = Literal["generate", "edit", "regenerate"]
ImageAction = Literal["execute", "require_authorization", "clarify", "unavailable", "text", "deferred"]

# rule：用户在普通聊天里用了明确的生图指令；skill：用户显式选择了生图技能；
# semantic：只有语义分类认为这是图片请求，没有用户的明确授权。
ImageOrigin = Literal["rule", "skill", "semantic"]

AUTHORIZED_ORIGINS = frozenset({"rule", "skill"})


@dataclass(frozen=True)
class ImageIntent:
    """一次请求中与图片相关的语义，不含任何能力或授权判断。"""

    operation: ImageOperation | None
    origin: ImageOrigin
    deferred: bool = False
    text_only: bool = False
    reference_resolved: bool = True


@dataclass(frozen=True)
class ImageRoute:
    """路由结论；code 供运行回执和补救选择使用，message 面向用户。"""

    action: ImageAction
    operation: ImageOperation | None
    code: str = ""
    message: str = ""


_MESSAGES = {
    "image_deferred": "你要求先不执行或先确认，所以没有提交图片任务。确认后再发送即可。",
    "image_clarify": "没有找到可沿用的上一张图或上一次画面描述。请描述要生成的画面，或发送需要修改的原图。",
    "image_service_unavailable": "当前没有可用的生图模型，所以没有提交图片任务。请在模型设置中配置后重试。",
    "image_authorization_required": (
        "这条消息看起来是要生成图片，但生图会产生费用，需要你明确授权。"
        "已保留你的画面描述：请在输入框选择“生图与改图”技能后发送“按刚才的描述生成”，无需重新输入。"
        "如果只想要文字，请回复“只要文字”。"
    ),
}


def decide_image_route(intent: ImageIntent, *, service_available: bool = True) -> ImageRoute:
    """按固定顺序决策：暂缓 > 文字交付 > 指代无法解析 > 能力不可用 > 授权。"""
    operation = intent.operation
    if intent.deferred:
        return ImageRoute("deferred", operation, "image_deferred", _MESSAGES["image_deferred"])
    if operation is None or intent.text_only:
        return ImageRoute("text", None)
    if not intent.reference_resolved:
        return ImageRoute("clarify", operation, "image_clarify", _MESSAGES["image_clarify"])
    if not service_available:
        return ImageRoute("unavailable", operation, "image_service_unavailable", _MESSAGES["image_service_unavailable"])
    if intent.origin in AUTHORIZED_ORIGINS:
        return ImageRoute("execute", operation)
    return ImageRoute("require_authorization", operation, "image_authorization_required", _MESSAGES["image_authorization_required"])


def image_service_available() -> bool:
    """当前账号是否配置了可用于生图的模型；只读取配置，不发起模型调用。"""
    from ..chat.studio_generate import studio_options

    return studio_options()["default_profile_id"] is not None
