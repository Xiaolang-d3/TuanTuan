"""Resolve an explicit repeat request against the immediately preceding image."""
from __future__ import annotations

import re

from ..agent.settings import get_agent_settings
from ..db import connect
from .image_assets import IMAGE_REPEAT_PREFIX, IMAGE_REPEAT_SUFFIX, image_generation_intent
from .studio_generate import confirmed_chat_proposal_prompt, retryable_chat_proposal_prompt


_REPEAT = re.compile(
    r"^(?:(?:请|帮我|麻烦你|麻烦)\s*)*"
    r"(?:(?:再|重新)(?:生成|画|绘制)(?:一张|一幅|一个版本)?(?:图片|图像|图)?"
    r"|再来(?:一张|一幅)(?:图片|图像|图)?)\s*[。！!]?$")


def resolve_image_followup(content: str, conversation_id: int, db_path=None) -> str | None:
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
                        "SELECT user_content FROM agent_execution_runs WHERE conversation_id=? "
                        "AND assistant_message_id=? AND user_message_id=? AND status='completed' LIMIT 1",
                        (conversation_id, assistant["id"], user["id"]),
                    ).fetchone()
                    # Durable input retains the subject across consecutive repeats.
                    # Legacy images fall back to their paired user instruction.
                    prompt = run["user_content"] if run else user["content"]
            if not prompt or not image_generation_intent(prompt, image_model_selected=True):
                return content
            if prompt.startswith(IMAGE_REPEAT_PREFIX) and prompt.endswith(IMAGE_REPEAT_SUFFIX):
                return prompt
            return f"{IMAGE_REPEAT_PREFIX}{prompt}{IMAGE_REPEAT_SUFFIX}"
    return content
