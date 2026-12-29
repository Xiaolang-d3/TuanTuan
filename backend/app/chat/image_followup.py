"""Resolve an explicit repeat request against the immediately preceding image."""
from __future__ import annotations

import re

from ..agent.settings import get_agent_settings
from ..db import connect
from .image_assets import IMAGE_REPEAT_PREFIX, IMAGE_REPEAT_SUFFIX, image_generation_intent
from .studio_generate import confirmed_chat_proposal_prompt, retryable_chat_proposal_prompt


_LEAD = r"^(?:(?:请|帮我|麻烦你|麻烦)\s*)*"
# 明确指向上一次描述的整句引用，如“就按上面这段生成图片”；后面不能再跟新的画面内容。
_DESCRIPTION_REFERENCE = (
    r"就?(?:按|按照|用|沿用|使用)(?:刚才|上面|上一个|之前|前面)"
    r"(?:的?(?:描述|提示词|要求)|这段(?:描述|文字|话|要求)?)"
    r"再?(?:生成|画|绘制|出图)(?:一张|一次)?(?:图片|图像|图)?"
)
_REPEAT = re.compile(
    _LEAD + r"(?:(?:再|重新)(?:生成|画|绘制)(?:一张|一幅|一次|一个版本)?(?:图片|图像|图)?"
    r"|再来(?:一张|一幅)(?:图片|图像|图)?"
    r"|" + _DESCRIPTION_REFERENCE + r")\s*[。！!]?$")
_DESCRIPTION = re.compile(_LEAD + _DESCRIPTION_REFERENCE + r"\s*[。！!]?$")
# 以“换个/保持/类似”开头的整句改动，指向上一张图而不是一幅全新的画面。
_RESTYLE = re.compile(r"^(?:(?:请|帮我|麻烦你|麻烦)\s*)*(?:换个|换一个|换种|保持|保留|沿用|维持)")
_VARIATION = re.compile(
    r"^(?:(?:请|帮我|麻烦你|麻烦)\s*)*(?:再)?(?:生成|做|来|画)?(?:一个|一张|一幅)?(?:类似|相似|同款|同风格)(?:的)?"
    r"(?:版本|图片|图像|图|一张|一个)?\s*[。！!]?$")


def previous_image_operation(text: str) -> str | None:
    """“换个风格”“保持构图不变”开头，或整句只是“生成一个类似版本”时，返回对上一张图的操作：edit 或 variation。"""
    text = text.strip()
    if _RESTYLE.match(text):
        return "edit"
    return "variation" if _VARIATION.fullmatch(text) else None


def is_image_repeat(content: str) -> bool:
    """是否为“再生成一张”这类不含画面描述、只能沿用上一张图要求的续图请求。"""
    return _REPEAT.fullmatch(content.strip()) is not None


def resolve_image_followup(content: str, conversation_id: int, db_path=None, *, image_skill: bool = False) -> str | None:
    """解析明确的续图请求；原任务状态不明时返回 None，禁止重新提交。"""
    if not _REPEAT.fullmatch(content.strip()):
        return content
    settings = get_agent_settings(db_path)
    with connect(db_path) as conn:
        conn.execute("BEGIN")
        messages = conn.execute(
            "SELECT m.id, m.role, m.content FROM chat_messages m JOIN conversations c ON c.id=m.conversation_id "
            "WHERE m.conversation_id=? AND m.id > c.context_cutoff_message_id ORDER BY m.id DESC LIMIT ?",
            (conversation_id, min(20, settings["context_message_limit"])),
        ).fetchall()
        for index in range(0, len(messages) - 1, 2):
            assistant, user = messages[index:index + 2]
            if assistant["role"] != "assistant" or user["role"] != "user":
                return content
            proposal = conn.execute(
                "SELECT request_id,prompt FROM chat_image_proposals WHERE assistant_message_id=? AND user_message_id=?",
                (assistant["id"], user["id"]),
            ).fetchone()
            if proposal is not None:
                prompt = (confirmed_chat_proposal_prompt(conn, assistant["id"], proposal)
                          or retryable_chat_proposal_prompt(conn, assistant["id"], proposal))
                if prompt is None:
                    return None
                if not settings["conversation_memory_enabled"]:
                    return content
            else:
                image = conn.execute(
                    "SELECT operation_id FROM chat_image_assets WHERE conversation_id=? AND message_id=? LIMIT 1",
                    (conversation_id, assistant["id"]),
                ).fetchone()
                if image is None:
                    pending = image_skill and conn.execute(
                        "SELECT user_content FROM agent_execution_runs WHERE conversation_id=? AND assistant_message_id=? "
                        "AND user_message_id=? AND stop_reason='image_authorization_required' LIMIT 1",
                        (conversation_id, assistant["id"], user["id"]),
                    ).fetchone()
                    if pending:
                        # 上一轮只识别出生图意图而缺少授权：用户启用技能后沿用当时保留的描述，不必重新输入。
                        if not settings["conversation_memory_enabled"]:
                            return content
                        return f"{IMAGE_REPEAT_PREFIX}{pending['user_content']}{IMAGE_REPEAT_SUFFIX}"
                    # 技能已授权出图：“按上面这段”指向上一轮用户写下的画面描述；“再来一张”仍只沿用上一张图。
                    if image_skill and _DESCRIPTION.fullmatch(content.strip()) and not _REPEAT.fullmatch(user["content"].strip()):
                        if not settings["conversation_memory_enabled"]:
                            return content
                        return f"{IMAGE_REPEAT_PREFIX}{user['content'].strip()}{IMAGE_REPEAT_SUFFIX}"
                    # Only an earlier rejected repeat can be skipped. A new
                    # proposal must have its own confirmed image before reuse.
                    if _REPEAT.fullmatch(user["content"].strip()):
                        operation = conn.execute(
                            "SELECT 1 FROM agent_execution_runs r JOIN chat_image_operations o ON o.id=r.run_id "
                            "WHERE r.conversation_id=? AND r.user_message_id=? AND o.status!='done'", (conversation_id, user["id"]),
                        ).fetchone()
                        if operation is not None:
                            return None
                        continue
                    return content
                if not settings["conversation_memory_enabled"]:
                    return content
                # A Chat confirmation now replies in this same conversation, so the
                # paired user turn here may just be the short confirmation echo, not
                # the original description. Recover it through the proposal that
                # this image's operation was submitted for, wherever it was asked.
                own_proposal = conn.execute(
                    "SELECT request_id,prompt,assistant_message_id FROM chat_image_proposals WHERE request_id=?",
                    (image["operation_id"],),
                ).fetchone()
                if own_proposal is not None:
                    prompt = confirmed_chat_proposal_prompt(conn, own_proposal["assistant_message_id"], own_proposal)
                else:
                    run = conn.execute(
                        "SELECT user_content,route_kind FROM agent_execution_runs WHERE conversation_id=? "
                        "AND assistant_message_id=? AND user_message_id=? AND status='completed' LIMIT 1",
                        (conversation_id, assistant["id"], user["id"]),
                    ).fetchone()
                    # Durable input retains the subject across consecutive repeats.
                    # Legacy images fall back to their paired user instruction.
                    prompt = run["user_content"] if run else user["content"]
            # 显式生图技能的运行已经获得用户授权，其画面描述不必再通过关键词分类。
            skill_prompt = image_skill and proposal is None and own_proposal is None and run is not None and run["route_kind"] == "image_skill"
            if not prompt or not (skill_prompt or image_generation_intent(prompt, image_model_selected=True)):
                return content
            if prompt.startswith(IMAGE_REPEAT_PREFIX) and prompt.endswith(IMAGE_REPEAT_SUFFIX):
                return prompt
            return f"{IMAGE_REPEAT_PREFIX}{prompt}{IMAGE_REPEAT_SUFFIX}"
    return content
