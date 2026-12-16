"""聊天发送前的只读上下文预览，不创建运行时或调用模型。"""
from __future__ import annotations

import sqlite3

from .. import platform_models
from ..agent.capability_resolver import attachment_only_request
from ..agent.memory import context as memory
from ..agent.model_purposes import catalog_vision_statuses, profile_with_vision_status, selection_catalog
from ..agent.model_router import model_context_limit, select_vision_profile
from ..db import connect
from ..domain import AgentMessage
from ..model_protocol import model_protocol_for_profile, resolve_model_protocol
from ..models.selection import is_chatgpt_subscription, model_output_types, select_model_for_purpose
from ..workspace import current_user_id
from .contracts import ContextOptions


def estimate_tokens(text: str) -> int:
    """粗估文本预算，每四个 ASCII 字符或一个非 ASCII 字符计一个 token，空串为零。"""
    ascii_count = len(text.encode("ascii", "ignore"))
    return len(text) - ascii_count + (ascii_count + 3) // 4


def resolve_limit(model_profile_id: str | None, vision: bool = False) -> int | None:
    """根据会话档案和看图需求预览执行模型的容量，无法确认时返回 None。"""
    from ..platform_ops import can_user_access_platform_models

    catalog = selection_catalog()
    profiles = {item["id"]: item for item in catalog["profiles"]}
    sources = {item["id"]: item for item in catalog["connections"]}
    defaults = catalog["purpose_defaults"]
    executor = model_profile_id or catalog["effective_execution_profile_id"]
    # 订阅默认覆盖阶段模型，普通聊天默认仅在没有阶段绑定时生效。
    chat = profiles.get(defaults.get("chat"))
    if not model_profile_id and not vision and chat and is_chatgpt_subscription(sources[chat["connection_id"]]):
        executor = chat["id"]
    if not executor and any(platform_models.is_platform_id(key) for key in sources):
        with connect(platform_models.platform_db_path()) as conn:
            row = conn.execute("SELECT default_model_profile_id FROM agent_settings WHERE id=1").fetchone()
        if row and row[0]:
            executor = platform_models.PREFIX + row[0]
    if vision and not executor:
        executor = defaults.get("vision")
    profile = profiles.get(executor)
    if not profile or not profile["enabled"] or not sources[profile["connection_id"]]["enabled"]:
        return None
    source = sources[profile["connection_id"]]
    if vision:
        if is_chatgpt_subscription(source):
            return None
        # selection_catalog(include_vision=True) 会冷启动 LiteLLM。这里只读取已保存的能力和已加载的元数据。
        records = {}
        for platform in {platform_models.is_platform_id(key) for key in profiles}:
            with connect(platform_models.platform_db_path() if platform else None) as conn:
                prefix = platform_models.PREFIX if platform else ""
                records.update({prefix + key: value for key, value in catalog_vision_statuses(conn).items()})
        catalog["profiles"] = [
            profile_with_vision_status(item, sources[item["connection_id"]], records.get(item["id"], {}))
            for item in profiles.values()
        ]
        selected = select_vision_profile(catalog, model_profile_id, executor)
        if not selected["eligible"]:
            return None
        profile = profiles[selected["profile_id"]]
    elif not is_chatgpt_subscription(source):
        types, _ = model_output_types(profile, source)
        base = source["effective_base_url"]
        protocol = model_protocol_for_profile(profile["model_name"], source["protocol"], profile["capabilities"], base)
        if (resolve_model_protocol(profile["model_name"], protocol, base) == "images"
                or (types and "chat" not in types) or profile["capabilities"].get("chat") == "unsupported"):
            selected = select_model_for_purpose(catalog, "chat", strict_capabilities=catalog["strict_capabilities"])
            if not selected["eligible"]:
                return None
            profile = profiles[selected["profile_id"]]
    if platform_models.is_platform_id(profile["id"]) and not can_user_access_platform_models(current_user_id()):
        return None
    return model_context_limit({
        **profile,
        "connection_revision": sources[profile["connection_id"]]["revision"],
        "protocol": sources[profile["connection_id"]]["protocol"],
    })


def preview_memory(conversation_id: int, content: str, options: ContextOptions) -> list[AgentMessage]:
    """按会话、待发内容和排除项预览记忆与个人规则，仅使用本地快照的词法匹配。"""
    if options.pause_memory or attachment_only_request(content):
        return []
    try:
        with connect() as conn:
            enabled = conn.execute(
                "SELECT 1 FROM conversations c JOIN agent_settings s ON s.id=1 "
                "WHERE c.id=? AND c.kernel='tuantuan' AND s.user_memory_enabled=1", (conversation_id,),
            ).fetchone()
        if not enabled:
            return []
        snapshot = memory._load_memory_snapshot(None)
    except (sqlite3.Error, ValueError, OSError):
        return []
    # 正式检索可能启动 FastEmbed，预览只使用同一快照中的词项、顺序和截断预算。
    terms = memory._lexical_terms(content)
    excluded = set(options.excluded_memories)
    lines = []
    ids = []
    remaining = memory.MEMORY_CONTEXT_CHAR_LIMIT
    for item in snapshot.items:
        if item.id in excluded or not terms.intersection(item.terms):
            continue
        summary = item.summary[:memory.MAX_CONTEXT_ITEM_CHARS]
        if len(summary) > remaining or len(ids) == memory.MEMORY_TOP_K:
            break
        lines.append(f"[记忆] {summary}")
        ids.append(item.id)
        remaining -= len(summary)
    if ids:
        lines.insert(0, memory._CONTEXT_PREAMBLE)
    rules = ""
    for rule in snapshot.rules:
        if len(rules) + len(rule) + 1 > memory.MEMORY_RULES_CHAR_LIMIT:
            break
        rules += rule + "\n"
    if rules:
        lines.extend(("[规则] 用户明确要求：", rules.rstrip()))
    return [AgentMessage(role="system", content="\n".join(lines), memory_ids=ids)] if lines else []
