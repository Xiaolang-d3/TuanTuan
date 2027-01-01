"""Deterministic model choices, independent of TaskRoute and tool permissions."""
from __future__ import annotations

import json
import sqlite3
import sys
from copy import deepcopy
from typing import Any, Callable, Literal

from pydantic import BaseModel, ConfigDict, Field

from ..domain import ModelRequest
from ..model_protocol import protocol_requires_api_key
from ..models import ModelProviderError
from ..models.selection import is_chatgpt_subscription
from .context_manager import ContextBudget, compact_optional_messages
from .model_binding import internal_model_selection, is_bound_selection, selection_identity
from . import settings


# verify 承担证据复核与终稿核验，排在 classify 之后，未单独配置时沿用其绑定。
STAGES = ("classify", "plan", "execute", "verify")
_SUBSCRIPTION_STAGE_ERROR = "ChatGPT 订阅只能统一用于当前聊天的所有阶段，不能单独配置为阶段模型"


class RoutingPolicy(BaseModel):
    model_config = ConfigDict(extra="forbid")
    roles: dict[Literal["classify", "plan", "execute", "verify"], str | None] = Field(default_factory=dict)
    strict_capabilities: bool = False


def restored_stages(stored: dict[str, Any]) -> dict[str, Any]:
    """补齐新增核验阶段之前保存的阶段绑定。

    参数：stored 为运行保存的 stage_selections。
    返回：缺少 verify 时按当时实际承担核验的 classify 绑定补齐，其余情况原样返回。
    """
    return stored if "verify" in stored or "classify" not in stored else {**stored, "verify": stored["classify"]}


def get_routing_policy(db_path=None) -> dict[str, Any]:
    from .model_catalog import _ensure_catalog

    _ensure_catalog(db_path)
    with settings.connect(db_path) as conn:
        row = conn.execute("SELECT version, payload_json FROM model_routing_policy WHERE id=1").fetchone()
    payload = json.loads(row["payload_json"])
    payload.pop("purpose_defaults", None)
    payload.pop("service_connection_id", None)
    return {**RoutingPolicy.model_validate(payload).model_dump(), "version": row["version"]}


def save_routing_policy(values: dict[str, Any], db_path=None) -> dict[str, Any]:
    from .model_catalog import _ensure_catalog, _profile, _connection

    policy = RoutingPolicy.model_validate({key: value for key, value in values.items() if key != "expected_version"})
    if any(value is not None and not value.strip() for value in policy.roles.values()):
        raise ValueError("阶段模型档案 ID 不能为空")
    _ensure_catalog(db_path)
    with settings._settings_lock(db_path), settings.connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        version = conn.execute("SELECT version FROM model_routing_policy WHERE id=1").fetchone()[0]
        if values.get("expected_version") != version:
            raise settings.AgentSettingsConflict("模型路由已更新，请读取最新版本后保存")
        for profile_id in policy.roles.values():
            if profile_id is not None:
                profile = _profile(conn, profile_id)
                connection = _connection(conn, profile["connection_id"])
                if not profile["enabled"] or not connection["enabled"]:
                    raise ValueError("阶段模型或连接已停用，请选择其他模型")
                if is_chatgpt_subscription(connection):
                    raise ValueError(_SUBSCRIPTION_STAGE_ERROR)
        previous = json.loads(conn.execute("SELECT payload_json FROM model_routing_policy WHERE id=1").fetchone()[0])
        merged = {**previous, **policy.model_dump()}
        conn.execute("UPDATE model_routing_policy SET version=version+1, payload_json=? WHERE id=1", (json.dumps(merged),))
    return {**policy.model_dump(), "version": version + 1}


def bind_model_stages(
    connection: dict[str, Any], *, explicit_profile: bool, selection: dict[str, Any] | None,
    resolve: Callable, policy: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Bind every role before the first call; restored runs ignore current policy."""
    result = deepcopy(connection)
    stored = (selection or {}).get("stage_selections")
    if selection is not None:
        if stored is None:
            if selection.get("policy_version") is not None:
                raise ValueError("运行的阶段模型绑定缺失，无法恢复")
            # Runs created before stage routing used one provider in every stage.
            return result
        if isinstance(stored, dict):
            stored = restored_stages(stored)
        if not isinstance(stored, dict) or set(stored) != set(STAGES) or not all(isinstance(value, dict) and is_bound_selection(value) for value in stored.values()):
            raise ValueError("运行的阶段模型绑定不完整，无法恢复")
        if not isinstance(selection.get("policy_version"), int) or selection["policy_version"] < 1 or not isinstance(selection.get("strict_capabilities", False), bool):
            raise ValueError("运行的阶段策略版本不完整，无法恢复")
        stages = {stage: resolve(selection=value) for stage, value in stored.items()}
        if selection_identity(stages["execute"]) != selection_identity(connection):
            raise ValueError("运行的执行模型与阶段绑定不匹配")
        for stage, value in stages.items():
            value["selection_reason"] = stored[stage].get("selection_reason", "restored_stage")
            if stored[stage].get("vision_status") == "supported":
                value["vision_status"] = "supported"
        if stages["execute"].get("vision_status") == "supported":
            result["vision_status"] = "supported"
        result.update(policy_version=selection.get("policy_version", 1), strict_capabilities=bool(selection.get("strict_capabilities", False)))
    else:
        policy = policy or {"version": 1, "roles": {}, "strict_capabilities": False}
        if is_chatgpt_subscription(connection):
            # One explicit authorization covers the whole turn. Do not resolve
            # unrelated stage roles or a legacy default (which may not exist).
            reason = "explicit_profile" if explicit_profile else connection.get("selection_reason", "default_profile")
            stages = {stage: {**connection, "selection_reason": reason} for stage in STAGES}
        else:
            roles = policy["roles"]
            default = connection if not explicit_profile else resolve()
            stages = {}
            for stage in STAGES:
                if stage == "execute" and explicit_profile:
                    chosen, reason = connection, "explicit_profile"
                elif roles.get(stage):
                    chosen, reason = resolve(roles[stage]), "stage_role"
                elif stage == "verify":
                    # 核验原先由 classify 档案承担，未单独配置时不能因新增阶段改用默认模型。
                    chosen, reason = stages["classify"], stages["classify"]["selection_reason"]
                else:
                    chosen, reason = default, "default_profile"
                stages[stage] = {**chosen, "selection_reason": reason}
        result = {**stages["execute"], "policy_version": policy["version"], "strict_capabilities": policy["strict_capabilities"]}
    if any(is_chatgpt_subscription(value) for value in stages.values()) and not all(
        is_chatgpt_subscription(value) and selection_identity(value) == selection_identity(result)
        and value.get("credential_fingerprint") == result.get("credential_fingerprint")
        for value in stages.values()
    ):
        raise ValueError(_SUBSCRIPTION_STAGE_ERROR)
    result["stage_connections"] = stages
    for value in stages.values():
        value["policy_version"] = result["policy_version"]
    result["stage_selections"] = {stage: internal_model_selection(value) for stage, value in stages.items()}
    return result


def _replace_executor(connection: dict[str, Any], chosen: dict[str, Any], reason: str) -> dict[str, Any]:
    chosen = {**chosen, "selection_reason": reason, "policy_version": connection["policy_version"]}
    if is_chatgpt_subscription(chosen):
        stages = {stage: {**chosen} for stage in STAGES}
    else:
        stages = deepcopy(connection["stage_connections"])
        stages["execute"] = chosen
    return {
        **connection, **chosen, "stage_connections": stages,
        "stage_selections": {stage: internal_model_selection(value) for stage, value in stages.items()},
    }


def _binding_catalog(catalog, connection):
    """Include the already resolved conversation preference in a metadata choice."""
    result = deepcopy(catalog)
    profile_id, connection_id = connection.get("profile_id"), connection.get("connection_id")
    if profile_id and connection_id:
        profile = {**connection, "id": profile_id, "enabled": True}
        source = {"id": connection_id, "enabled": True, "protocol": connection.get("model_protocol", "auto"),
                  "effective_base_url": connection.get("model_base_url", ""), "auth_kind": connection.get("auth_kind"),
                  "credential_status": connection.get("credential_status"),
                  "api_key_configured": connection.get("api_key_configured", bool(connection.get("api_key")))}
        # Do not overwrite saved source metadata shared by other profiles.
        if not any(item["id"] == connection_id for item in result.get("connections", [])):
            result.setdefault("connections", []).append(source)
        result["profiles"] = [item for item in result.get("profiles", []) if item["id"] != profile_id] + [profile]
    return result


def _live_purpose_exclusion(connection, purpose, *, strict_capabilities=False):
    from ..models.selection import purpose_exclusion
    source = {**connection, "protocol": connection.get("model_protocol", "auto"),
              "api_key_configured": connection.get("api_key_configured", bool(connection.get("api_key")))}
    return purpose_exclusion(connection, source, purpose, strict_capabilities=strict_capabilities)


def bind_image_model(connection: dict[str, Any], *, catalog: dict[str, Any], resolve: Callable, explicit_profile: bool = False) -> dict[str, Any]:
    """Choose once at the model-service boundary; this never retries image calls."""
    from ..models.selection import select_model_for_purpose
    available = _binding_catalog(catalog, connection)
    preferred = connection.get("profile_id") if explicit_profile or not catalog.get("purpose_defaults", {}).get("image") else None
    selected = select_model_for_purpose(available, "image", preferred_profile_id=preferred, strict_capabilities=connection.get("strict_capabilities", False))
    if not selected["eligible"]:
        raise ValueError(selected["error"])
    if selected["profile_id"] == connection.get("profile_id"):
        if _live_purpose_exclusion(connection, "image", strict_capabilities=connection.get("strict_capabilities", False)):
            raise ValueError("生图模型配置已变化，请重新发送请求")
        return connection
    chosen = resolve(selected["profile_id"])
    if _live_purpose_exclusion(chosen, "image", strict_capabilities=connection.get("strict_capabilities", False)):
        raise ValueError("生图模型配置已变化，请重新发送请求")
    return _replace_executor(connection, chosen, "image_default" if selected["reason"] == "purpose_default" else "image_intent")


def bind_text_model(connection: dict[str, Any], *, catalog: dict[str, Any], resolve: Callable) -> dict[str, Any]:
    """A pure Images selection must not receive questions or classification."""
    from ..model_protocol import resolve_model_protocol
    from ..models.selection import model_output_types, select_model_for_purpose
    selected = select_model_for_purpose(catalog, "chat", strict_capabilities=connection.get("strict_capabilities", False))
    if not selected["eligible"]:
        raise ValueError(selected["error"])
    chosen = resolve(selected["profile_id"])
    if _live_purpose_exclusion(chosen, "chat", strict_capabilities=connection.get("strict_capabilities", False)):
        raise ValueError("聊天模型配置已变化，请重新发送请求")
    result = _replace_executor(connection, chosen, "text_intent")
    # Keep configured text stage roles; repair known non-chat defaults that
    # classify/plan inherited before purpose defaults were introduced.
    for stage, value in result["stage_connections"].items():
        types, _ = model_output_types(value, {"protocol": value.get("model_protocol", "auto")})
        if (resolve_model_protocol(value["model_name"], value.get("model_protocol"), value.get("model_base_url", "")) == "images"
                or (types and "chat" not in types) or value.get("capabilities", {}).get("chat") == "unsupported"):
            result["stage_connections"][stage] = {**result["stage_connections"]["execute"]}
    result["stage_selections"] = {stage: internal_model_selection(value) for stage, value in result["stage_connections"].items()}
    return result


def select_vision_profile(catalog: dict, profile_id: str | None, executor_id: str | None) -> dict:
    """按显式选择、视觉默认和执行档案的顺序返回看图候选及可用性。"""
    from ..models.selection import select_model_for_purpose

    if profile_id:
        selected = select_model_for_purpose(catalog, "vision", profile_id)
        if selected["eligible"]:
            return selected
    return select_model_for_purpose(
        catalog, "vision", catalog.get("purpose_defaults", {}).get("vision"), preferred_profile_id=executor_id,
    )


def bind_vision_model(connection: dict[str, Any], *, catalog: dict[str, Any], resolve: Callable, profile_id: str | None = None) -> dict[str, Any]:
    """为执行阶段绑定可用的看图候选，指定的默认模型不可用时抛出 ValueError。"""
    default_id = catalog.get("purpose_defaults", {}).get("vision")
    selected = select_vision_profile(catalog, profile_id, connection.get("profile_id"))
    if not selected["eligible"]:
        if default_id:
            raise ValueError(f"图像理解默认模型当前不可用，请在模型配置中更换或设为自动选择。{selected['error']}")
        # Preserve existing unverified-model behavior when no default is set.
        return connection
    chosen = connection if selected["profile_id"] == connection.get("profile_id") else resolve(selected["profile_id"])
    protocol = chosen.get("resolved_model_protocol", "openai")
    if protocol == "images" or (protocol_requires_api_key(protocol) and not chosen.get("api_key")):
        raise ValueError("图像理解模型配置已变化，请检查服务连接")
    reason = "vision_default" if selected["profile_id"] == default_id and profile_id != default_id else "vision_input"
    return _replace_executor(connection, {**chosen, "vision_status": "supported"}, reason)


def _loaded_litellm_context_limit(protocol: str | None, name: str | None) -> int | None:
    """仅在 LiteLLM 已加载时查询模型上下文窗口，避免冷启动开销。"""
    if not protocol or not name or "litellm" not in sys.modules:
        return None
    from ..model_network import hosted_models
    from ..models.litellm_core import model_string

    if protocol == "ollama" and hosted_models():
        return None
    litellm = sys.modules.get("litellm")
    get_info = getattr(litellm, "get_model_info", None)
    if not callable(get_info):
        return None
    cleaned = name.strip()
    if not cleaned:
        return None
    candidates = [model_string(protocol, cleaned), cleaned]
    if "/" in cleaned:
        candidates.append(cleaned.rsplit("/", 1)[-1])
    for candidate in candidates:
        try:
            info = get_info(candidate)
        except Exception:
            continue
        if isinstance(info, dict) and info:
            limit = info.get("max_input_tokens") or info.get("max_tokens")
            if isinstance(limit, int) and not isinstance(limit, bool) and limit > 0:
                return limit
    return None


def model_context_limit(connection: dict) -> int | None:
    """读取绑定档案的容量，未配置时依次回退同版本目录缓存与已加载的 LiteLLM 元数据。"""
    from ..models.catalog_discovery import _public_cached_entry
    from ..platform_models import PREFIX, is_platform_id, platform_db_path

    if connection.get("context_limit") is not None:
        return connection["context_limit"]
    source = connection.get("connection_id")
    revision = connection.get("connection_revision")
    name = connection.get("model_name")
    protocol = connection.get("resolved_model_protocol") or connection.get("protocol")
    if not source or not revision or not name:
        return _loaded_litellm_context_limit(protocol, name)
    # 目录容量只用于展示和预估，不启用按字节限制请求的硬性校验。
    row = None
    try:
        with settings.connect(platform_db_path() if is_platform_id(source) else None) as conn:
            row = conn.execute(
                "SELECT metadata_json FROM model_catalog_entries "
                "WHERE connection_id=? AND connection_revision=? AND model_id=?",
                (source.removeprefix(PREFIX), revision, name),
            ).fetchone()
    except sqlite3.Error:
        row = None
    cached_limit = (_public_cached_entry(name, row[0]) or {}).get("context_window") if row else None
    if cached_limit is not None:
        return cached_limit
    return _loaded_litellm_context_limit(protocol, name)


class ModelRouter:
    def __init__(self, connections: dict[str, dict[str, Any]], providers: dict[str, Any], *, strict_capabilities: bool = False) -> None:
        self._connections = deepcopy(connections)
        self._providers = dict(providers)
        self._strict = strict_capabilities

    @property
    def execution_context_limit(self) -> int | None:
        """返回本次执行绑定的上下文容量，未知时返回 None。"""
        return model_context_limit(self._connections["execute"])

    def answer_context_limit(self, metadata: dict) -> int | None:
        """检查回答的模型身份，回退或与本轮绑定不符时不展示原模型容量。"""
        executor = self._connections["execute"]
        if metadata.get("fallback_from_profile_id") or any(
            metadata.get(f"answered_{key}") and metadata[f"answered_{key}"] != executor.get(key)
            for key in ("profile_id", "model_name")
        ):
            return None
        return self.execution_context_limit

    def select(self, stage: str, request: ModelRequest, *, streaming: bool = False) -> tuple[Any, dict[str, Any]]:
        provider, selection, _ = self._select(stage, request, streaming=streaming, compact=False)
        return provider, selection

    def select_for_call(self, stage: str, request: ModelRequest, *, streaming: bool = False) -> tuple[Any, dict[str, Any], ModelRequest]:
        return self._select(stage, request, streaming=streaming, compact=True)

    def _select(self, stage: str, request: ModelRequest, *, streaming: bool, compact: bool) -> tuple[Any, dict[str, Any], ModelRequest]:
        connection = self._connections[stage]
        if is_chatgpt_subscription(connection) and (
            request.response_format is not None or request.parameters.get("background")
            or request.image_generation or request.image_size
            or any(message.payload.get("image_urls") for message in request.messages)
        ):
            raise ModelProviderError("subscription_sharing_unsupported_capability", "ChatGPT 订阅仅支持交互式文本聊天")
        required = []
        if request.tools and request.tool_choice != "none":
            required.append("tools")
        if any(message.payload.get("image_urls") for message in request.messages):
            required.append("vision")
        if streaming and not request.image_generation:
            required.append("streaming")
        if request.image_generation:
            required.append("image_generation")
        capabilities = connection.get("capabilities", {})
        if connection.get("vision_status"):
            capabilities = {**capabilities, "vision": connection["vision_status"]}
        if request.image_generation and capabilities.get("image_generation") == "unsupported":
            raise ModelProviderError("image_generation_unsupported", "当前连接暂不支持生成图片。你可以继续聊天，或接入支持生图的模型后再试。")
        unknown = [capability for capability in required if capabilities.get(capability, "unknown") == "unknown"]
        unavailable = [capability for capability in required if capabilities.get(capability) == "unsupported"]
        if unavailable or (unknown and self._strict):
            labels = {"tools": "工具调用", "vision": "图片输入", "streaming": "流式输出", "image_generation": "图片生成"}
            detail = "、".join(labels[item] for item in unavailable or unknown)
            raise ModelProviderError("model_capability_unavailable", f"{stage} 阶段的模型不满足所需能力：{detail}" + ("（尚未验证）" if not unavailable else ""))
        # A conservative byte upper bound, including tool definitions, is used
        # when a configured context limit exists. No tokenizer is assumed.
        context_limit = connection.get("context_limit")
        if context_limit is not None:
            if "vision" in required:
                raise ModelProviderError("model_context_limit", f"{stage} 阶段包含图片，当前无法可靠估算图片上下文用量；请使用未设置文本上下文限制的档案")
            from ..models.openai_compatible import SYSTEM_PROMPT

            system_bound = len((SYSTEM_PROMPT + settings.persona_prompt(settings.get_agent_settings())).encode("utf-8"))
            profile_limit = connection.get("parameters", {}).get("max_output_tokens")
            if profile_limit is None and "max_output_tokens" not in request.parameters:
                raise ModelProviderError("model_context_limit", f"{stage} 阶段已设置上下文限制，请同时配置输出长度上限")
            output_limit = request.parameters.get("max_output_tokens", profile_limit or 0)
            if profile_limit is not None:
                output_limit = min(profile_limit, output_limit)
            budget = ContextBudget.for_request(
                request, context_limit=context_limit, system_bound=system_bound, output_limit=output_limit,
            )
            if compact and budget.excess_bytes > 0:
                messages = compact_optional_messages(request.messages, budget.excess_bytes)
                if messages is not request.messages:
                    request = request.model_copy(update={"messages": messages})
                    budget = ContextBudget.for_request(
                        request, context_limit=context_limit, system_bound=system_bound, output_limit=output_limit,
                    )
            if budget.excess_bytes > 0:
                raise ModelProviderError("model_context_limit", f"{stage} 阶段输入与输出预留超过所选模型的上下文限制")
        provider = self._providers.get(stage)
        if provider is None:
            raise ModelProviderError("model_not_configured", f"{stage} 阶段的模型尚未配置可用凭证，请检查模型设置")
        selection = internal_model_selection(connection)
        selection["stage"] = stage
        selection["capability_status"] = "unverified" if unknown else "satisfied"
        return provider, selection, request
