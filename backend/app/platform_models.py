"""平台统一提供的模型：独立的平台库，只读合并进每个用户的模型目录。

平台库复用工作区模型目录的全部结构与逻辑（连接、档案、路由、凭证），
密钥按平台库路径命名空间保存在密钥存储中，用户侧永远拿不到明文。
对用户暴露的 id 带 ``platform:`` 前缀，运行时按前缀回到平台库解析。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from .branding import DATABASE_NAME
from .workspace import data_dir, ensure_workspace_db, mark_workspace_initialized, resolve_db_path

PREFIX = "platform:"
_PUBLIC_CONNECTION_FIELDS = ("name", "enabled", "revision", "protocol", "model_protocol", "detected_protocol", "protocol_label", "auth_kind")
_PUBLIC_PROFILE_FIELDS = ("name", "model_name", "enabled", "revision", "context_limit", "reasoning_effort", "output_types", "output_types_source", "supported_purposes", "video_options")
_PUBLIC_CAPABILITIES = ("chat", "vision", "tools", "streaming", "image_generation", "video_generation")


def platform_db_path() -> Path:
    return data_dir() / "platform" / DATABASE_NAME


def is_platform_id(value: Any) -> bool:
    return str(value or "").startswith(PREFIX)


def ensure_platform_db() -> Path:
    """创建并升级平台库，返回其路径。"""
    from .persistence.upgrades import initialize_workspace
    path = platform_db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    initialize_workspace(path)
    mark_workspace_initialized(path)
    return path


def existing_platform_db() -> Path | None:
    """返回已存在的平台库路径；若为普通文件，则按进程缓存确保已完成 schema 升级。"""
    path = platform_db_path()
    if not path.exists():
        return None
    if path.is_file():
        ensure_workspace_db(path)
    return path


def is_platform_db(db_path: str | Path | None) -> bool:
    return resolve_db_path(db_path) == platform_db_path()


def _prefixed(value: Any) -> str | None:
    return f"{PREFIX}{value}" if value else None


def published_platform_records(platform: dict[str, Any]) -> tuple[list[dict], list[dict]]:
    """从平台目录中取出已启用的档案及其已启用的连接，保持目录顺序。"""
    enabled = {item["id"] for item in platform["connections"] if item["enabled"]}
    profiles = [item for item in platform["profiles"] if item["enabled"] and item["connection_id"] in enabled]
    published = {item["connection_id"] for item in profiles}
    return [item for item in platform["connections"] if item["id"] in published], profiles


def merge_platform_catalog(catalog: dict[str, Any]) -> dict[str, Any]:
    """把平台已发布（连接与档案均启用）的模型追加到用户目录，标记为只读平台模型。"""
    path = existing_platform_db()
    if path is None:
        return catalog
    from . import platform_ops
    from .workspace import current_user_id

    if not platform_ops.can_user_access_platform_models(current_user_id()):
        return catalog
    from .agent.model_catalog import get_model_catalog
    platform = get_model_catalog(path)
    published_connections, published_profiles = published_platform_records(platform)
    connections = [
        {key: item[key] for key in _PUBLIC_CONNECTION_FIELDS if key in item}
        | {"id": PREFIX + item["id"], "scope": "platform", "readonly": True}
        for item in published_connections
    ]
    profiles = []
    for item in published_profiles:
        capabilities = item.get("capabilities") or {}
        profiles.append({
            **{key: item[key] for key in _PUBLIC_PROFILE_FIELDS if key in item},
            "capabilities": {key: capabilities[key] for key in _PUBLIC_CAPABILITIES if capabilities.get(key) in ("supported", "unsupported", "unknown")},
            "id": PREFIX + item["id"], "connection_id": PREFIX + item["connection_id"],
            "scope": "platform", "readonly": True,
        })
    default = next((item["id"] for item in profiles if item["id"] == _prefixed(platform["default_profile_id"])), None)
    live = {item["id"] for item in profiles}
    # 用户未设某用途的默认模型时，沿用平台为该用途设置的默认。
    purpose_defaults = {
        purpose: selected or next((_prefixed(value) for key, value in platform["purpose_defaults"].items() if key == purpose and _prefixed(value) in live), None)
        for purpose, selected in catalog["purpose_defaults"].items()
    }
    return catalog | {
        "purpose_defaults": purpose_defaults,
        "connections": [*catalog["connections"], *connections],
        "profiles": [*catalog["profiles"], *profiles],
        "platform_default_profile_id": default,
        # 用户没有自己的默认模型时，使用平台默认。
        "default_profile_id": catalog["default_profile_id"] or default,
    }


def platform_default_profile_id() -> str | None:
    """平台默认档案的带前缀 id；平台库不存在或未设默认时为 None。"""
    path = existing_platform_db()
    if path is None:
        return None
    from .agent.model_catalog import get_model_catalog
    return _prefixed(get_model_catalog(path)["default_profile_id"])


def resolve_platform_profile(profile_id: str, selection: dict[str, Any] | None, resolve_credentials: bool, check_quota: bool) -> dict[str, Any]:
    """在平台库解析带前缀的档案，结果 id 回写成带前缀形式。"""
    from .agent.model_catalog import get_profile_connection
    if resolve_credentials and check_quota:
        from . import platform_ops
        from .workspace import current_user_id
        platform_ops.check_platform_quota(current_user_id())
    bare = {key: value.removeprefix(PREFIX) if key in ("profile_id", "connection_id") and isinstance(value, str) else value for key, value in (selection or {}).items()}
    resolved = get_profile_connection(profile_id.removeprefix(PREFIX), existing_platform_db() or platform_db_path(), bare if selection is not None else None, resolve_credentials=resolve_credentials)
    return resolved | {"profile_id": PREFIX + resolved["profile_id"], "connection_id": PREFIX + resolved["connection_id"], "scope": "platform"}


def get_platform_fallback_policy() -> dict[str, Any]:
    """读取平台备用路由策略（仅返回已发布档案，并带 platform: 前缀）。"""
    from .agent.model_catalog import get_model_catalog
    from .agent.model_routing import DEFAULT_FALLBACK_POLICY, get_fallback_policy

    path = existing_platform_db()
    if path is None:
        return {**DEFAULT_FALLBACK_POLICY}
    policy = get_fallback_policy(path)
    _, published_profiles = published_platform_records(get_model_catalog(path))
    live = {item["id"] for item in published_profiles}
    for key in ("fallback_profile_ids", "context_window_profile_ids", "content_policy_profile_ids"):
        policy[key] = [PREFIX + item for item in policy[key] if item in live]
    return policy


def resolve_platform_service(connection_id: str) -> dict[str, Any]:
    from .agent.model_catalog import get_service_connection
    resolved = get_service_connection(connection_id.removeprefix(PREFIX), existing_platform_db() or platform_db_path())
    return resolved | {"connection_id": connection_id, "scope": "platform"}


def platform_profile_source(profile_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """读取平台档案及其连接（含密钥是否已配置），供用户把平台模型设为场景默认。"""
    from .agent import settings
    from .agent.model_catalog import _connection, _profile
    with settings.connect(existing_platform_db() or platform_db_path()) as conn:
        profile = _profile(conn, profile_id.removeprefix(PREFIX))
        source = _connection(conn, profile["connection_id"])
    return profile, source
