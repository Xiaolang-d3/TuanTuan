"""Workspace model connections, profiles and immutable configuration versions."""
from __future__ import annotations

from ..branding import display_name, env

import hashlib
import hmac
import json
import math
import os
import sqlite3
from pathlib import Path
from typing import Any, Callable
from uuid import uuid4

from .. import chatgpt_subscription as subscription
from ..db import db_domain_version
from ..workspace import resolve_db_path
from ..model_connection import normalize_api_root, resolve_model_connection
from ..models.catalog_discovery import _public_cached_entry, discovered_entry, provider_capabilities
from ..models.selection import model_output_types
from ..models.video_options import resolve_video_options, validate_video_override
from ..model_protocol import model_protocol_candidates, model_protocol_for_profile, PROTOCOL_LABELS, connection_protocol_label, normalize_detected_protocol, normalize_model_protocol, resolve_model_protocol
from ..secret_store import secret_backend_name, secret_storage_writable, secret_reference_backend, SecretStoreUnavailable
from .. import platform_models
from . import settings


_CAPABILITY_NAMES = ("vision", "tools", "streaming", "image_generation")
REASONING_EFFORTS = ("low", "medium", "high")
_SETTINGS_CACHE_LIMIT = 256
_PUBLIC_SETTINGS_CACHE: dict[str, dict[str, Any]] = {}
_ENSURED_CATALOGS: dict[str, tuple[int, int, int]] = {}


def _catalog_file_identity(path: Path) -> tuple[int, int] | None:
    try:
        stat = os.stat(path)
    except FileNotFoundError:
        return None
    return (stat.st_dev, stat.st_ino)


def _store_public_settings_cache(key: str, entry: dict[str, Any]) -> None:
    if key not in _PUBLIC_SETTINGS_CACHE and len(_PUBLIC_SETTINGS_CACHE) >= _SETTINGS_CACHE_LIMIT:
        oldest = next(iter(_PUBLIC_SETTINGS_CACHE))
        _PUBLIC_SETTINGS_CACHE.pop(oldest, None)
    _PUBLIC_SETTINGS_CACHE[key] = entry


def connect(db_path):
    # Reuse the settings adapter so legacy save failure/migration guarantees
    # remain covered by the same deterministic storage tests.
    return settings.connect(db_path)


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _decode_profile(row: Any) -> dict[str, Any]:
    result = dict(row)
    result["enabled"] = bool(result["enabled"])
    result["parameters"] = json.loads(result.pop("parameters_json", "{}"))
    result["capabilities"] = {name: "unknown" for name in _CAPABILITY_NAMES} | json.loads(result.pop("capabilities_json", "{}"))
    result["reasoning_effort"] = normalize_reasoning_effort(result.get("reasoning_effort"))
    return result


def normalize_reasoning_effort(value: Any) -> str | None:
    normalized = str(value or "").strip().lower()
    return normalized if normalized in REASONING_EFFORTS else None


def _decode_connection(row: Any) -> dict[str, Any]:
    result = dict(row)
    result["enabled"] = bool(result["enabled"])
    result["detected_protocol"] = normalize_detected_protocol(result.get("detected_protocol"))
    if result["secret_ref"] == subscription.AUTH_KIND:
        result["auth_kind"] = subscription.AUTH_KIND
    return result


def _connection(conn, connection_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM model_connections WHERE id = ?", (connection_id,)).fetchone()
    if row is None:
        raise ValueError("模型连接不存在")
    return _decode_connection(row)


def _with_discovery(profile, entry):
    if not entry:
        return profile
    overrides = profile["capabilities"]
    evidence = provider_capabilities(entry)
    # 仅在读取时合并，避免把目录证据写成永久覆盖。用户设为 unknown 即恢复跟随目录。
    effective = {**overrides, **{key: value for key, value in evidence.items() if overrides.get(key, "unknown") == "unknown"}}
    result = {**profile, "discovery": entry, "capability_overrides": overrides, "capabilities": effective}
    if "chat" in evidence and all(overrides.get(key, "unknown") == "unknown" for key in ("chat", "image_generation", "video_generation")):
        result["output_types_source"] = "provider"
    return result


def _catalog_profiles(conn):
    rows = conn.execute("""SELECT p.*, e.metadata_json FROM model_profiles p
        JOIN model_connections c ON c.id=p.connection_id
        LEFT JOIN model_catalog_entries e ON e.connection_id=c.id AND e.connection_revision=c.revision AND e.model_id=p.model_name
        WHERE c.deleted_at IS NULL AND p.deleted_at IS NULL ORDER BY p.created_at, p.id""")
    profiles = []
    for row in rows:
        profile = _decode_profile(row)
        metadata = profile.pop("metadata_json")
        entry = _public_cached_entry(profile["model_name"], metadata) if metadata else None
        profiles.append(_with_discovery(profile, entry))
    return profiles


def _profile(conn, profile_id: str) -> dict[str, Any]:
    profile = _saved_profile(conn, profile_id)
    source = _connection(conn, profile["connection_id"])
    return _with_discovery(profile, discovered_entry(conn, source["id"], source["revision"], profile["model_name"]))


def _saved_profile(conn, profile_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM model_profiles WHERE id = ?", (profile_id,)).fetchone()
    if row is None:
        raise ValueError("模型档案不存在")
    return _decode_profile(row)


def _version(conn, kind: str, record: dict[str, Any]) -> None:
    id_column = "connection_id" if kind == "connection" else "profile_id"
    conn.execute(
        f"INSERT INTO model_{kind}_versions ({id_column}, revision, payload_json) VALUES (?, ?, ?)",
        (record["id"], record["revision"], _json(record)),
    )


def _secret(connection: dict[str, Any], model_name: str, db_path) -> tuple[str, str, str]:
    reference = str(connection.get("secret_ref") or "none")
    if reference == subscription.AUTH_KIND:
        raise SecretStoreUnavailable("ChatGPT 订阅不提供 API Key")
    if reference == "none":
        return "", "none", ""
    if reference == settings._ENVIRONMENT_REF:
        row = {
            "model_name": model_name, "model_base_url": connection["effective_base_url"],
            "model_protocol": connection["protocol"], "connection_id": connection["id"], "config_revision": 0,
        }
        value, warning = settings._environment_credential(row)
        return value, "environment" if value else "none", warning
    if reference.startswith("legacy:"):
        # Only the existing v26 field may contain a pending old plaintext key;
        # no new connection/profile/version table copies that credential.
        with connect(db_path) as conn:
            alias = conn.execute("SELECT secret_ref FROM model_credential_aliases WHERE reference = ?", (reference,)).fetchone()
        if alias:
            value = settings.get_secret(alias[0], db_path)
            if not value:
                raise SecretStoreUnavailable("历史模型凭证暂不可读取，无法恢复原配置")
            return value, alias[0].partition(":")[0], ""
        row = settings._row(db_path)
        if row["connection_id"] != connection["id"] or row.get("model_secret_ref"):
            raise SecretStoreUnavailable("历史模型凭证尚未迁移，无法恢复原配置")
        value = str(row.get("model_api_key") or "")
        return value, "legacy" if value else "none", "旧密钥尚未迁入安全存储，原字段已保留"
    value = settings.get_secret(reference, db_path)
    if not value:
        raise SecretStoreUnavailable("已保存的安全凭证暂不可读取，原配置已保留")
    return value, reference.partition(":")[0], ""


def _secret_preview(connection: dict[str, Any], model_name: str, db_path) -> tuple[str, str, str, bool, str]:
    """Display saved state without authenticating to the OS keychain."""
    reference = str(connection.get("secret_ref") or "none")
    if reference == subscription.AUTH_KIND:
        authorized = bool(subscription.binding(resolve_db_path(db_path), connection["id"]))
        return "", "none", "", False, "available" if authorized else "unavailable"
    if reference.startswith("legacy:"):
        with connect(db_path) as conn:
            alias = conn.execute("SELECT secret_ref FROM model_credential_aliases WHERE reference=?", (reference,)).fetchone()
        if alias:
            reference = alias[0]
    if reference.startswith("keyring:"):
        source = secret_reference_backend(reference, db_path)
        return "", source, "", True, "saved_unverified"
    value, source, warning = _secret(connection, model_name, db_path)
    return value, source, warning, bool(value), "available" if value else "missing"


def _public_connection(connection: dict[str, Any], db_path) -> dict[str, Any]:
    result = {name: value for name, value in connection.items() if name != "secret_ref"}
    try:
        _, source, warning, configured, status = _secret_preview(connection, "", db_path)
    except SecretStoreUnavailable as exc:
        source, warning, configured, status = "none", str(exc), False, "unavailable"
    detected = normalize_detected_protocol(connection.get("detected_protocol")) if normalize_model_protocol(connection["protocol"]) == "auto" else None
    result.update(detected_protocol=detected, detected_protocol_label=PROTOCOL_LABELS[detected] if detected else None,
                  protocol_label=connection_protocol_label(connection["protocol"], detected, "", connection.get("effective_base_url") or ""))
    result.update(model_base_url=connection["base_url"], model_protocol=connection["protocol"], api_key_configured=configured, credential_status=status, api_key_source=source, secret_storage=secret_backend_name(), secret_storage_writable=secret_storage_writable(), secret_migration_warning=warning)
    if connection.get("auth_kind") == subscription.AUTH_KIND:
        result["protocol_label"] = "ChatGPT 订阅"
    return result


def _ensure_catalog(db_path) -> None:
    resolved = resolve_db_path(db_path)
    key = str(resolved.resolve())
    with settings._settings_lock(db_path):
        ident = _catalog_file_identity(resolved)
        write_ver = db_domain_version("settings", resolved)
        if ident is not None and _ENSURED_CATALOGS.get(key) == (*ident, write_ver):
            return
        with connect(db_path) as conn:
            row_raw = conn.execute("SELECT * FROM agent_settings WHERE id = 1").fetchone()
            if row_raw is None:
                raise ValueError("模型设置尚未初始化")
            row = dict(row_raw)
            has_policy = conn.execute("SELECT 1 FROM model_routing_policy WHERE id = 1").fetchone() is not None
            profile_ok = bool(row.get("default_model_profile_id")) and conn.execute(
                "SELECT 1 FROM model_profiles WHERE id = ?", (row["default_model_profile_id"],)
            ).fetchone() is not None
        if row.get("model_config_initialized") and row.get("connection_id") and has_policy:
            if profile_ok:
                if row.get("model_api_key") and not row.get("model_secret_ref"):
                    settings._credential(row, db_path)
                new_ident = _catalog_file_identity(resolved)
                if new_ident is not None:
                    _ENSURED_CATALOGS[key] = (*new_ident, db_domain_version("settings", resolved))
                return
            if not str(row.get("model_name") or "").strip():
                new_ident = _catalog_file_identity(resolved)
                if new_ident is not None:
                    _ENSURED_CATALOGS[key] = (*new_ident, db_domain_version("settings", resolved))
                return
        row = settings._initialize_connection(db_path)
        if not has_policy:
            with connect(db_path) as conn:
                # Routing preferences exist independently of a selected model.
                conn.execute("INSERT OR IGNORE INTO model_routing_policy (id, version, payload_json) VALUES (1, 1, '{}')")
        with connect(db_path) as conn:
            if row.get("default_model_profile_id") and conn.execute("SELECT 1 FROM model_profiles WHERE id = ?", (row["default_model_profile_id"],)).fetchone():
                if row.get("model_api_key") and not row.get("model_secret_ref"):
                    settings._credential(row, db_path)
                new_ident = _catalog_file_identity(resolved)
                if new_ident is not None:
                    _ENSURED_CATALOGS[key] = (*new_ident, db_domain_version("settings", resolved))
                return
        if not str(row.get("model_name") or "").strip():
            new_ident = _catalog_file_identity(resolved)
            if new_ident is not None:
                _ENSURED_CATALOGS[key] = (*new_ident, db_domain_version("settings", resolved))
            return
        key_secret, _, _ = settings._credential(row, db_path)
        row = settings._row(db_path)
        resolved_conn = settings._connection(row, key_secret)
        connection_id = row["connection_id"]
        reference = str(row.get("model_secret_ref") or "none")
        if not row.get("model_secret_ref") and row.get("model_api_key"):
            reference = f"legacy:{connection_id}"
        profile_id = str(uuid4())
        with connect(db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute("SELECT default_model_profile_id FROM agent_settings WHERE id = 1").fetchone()[0]
            if existing and conn.execute("SELECT 1 FROM model_profiles WHERE id = ?", (existing,)).fetchone():
                return
            conn.execute("""INSERT OR IGNORE INTO model_connections (id, name, base_url, effective_base_url, protocol, secret_ref, data_boundary)
                            VALUES (?, '默认连接', ?, ?, ?, ?, ?)""", (connection_id, row["model_base_url"], resolved_conn["model_base_url"], row["model_protocol"], reference, connection_id))
            conn.execute("INSERT INTO model_profiles (id, connection_id, model_name, name) VALUES (?, ?, ?, ?)", (profile_id, connection_id, row["model_name"], row["model_name"]))
            if not conn.execute("SELECT 1 FROM model_connection_versions WHERE connection_id = ?", (connection_id,)).fetchone():
                _version(conn, "connection", _connection(conn, connection_id))
            _version(conn, "profile", _profile(conn, profile_id))
            conn.execute("UPDATE agent_settings SET default_model_profile_id = ? WHERE id = 1", (profile_id,))
            conn.execute("INSERT OR IGNORE INTO model_routing_policy (id, version, payload_json) VALUES (1, 1, '{}')")
        new_ident = _catalog_file_identity(resolved)
        if new_ident is not None:
            _ENSURED_CATALOGS[key] = (*new_ident, db_domain_version("settings", resolved))


def get_model_catalog(db_path: str | Path | None = None) -> dict[str, Any]:
    """读取当前连接版本的模型目录，返回有效能力及编辑用的原始覆盖值。"""
    from .model_purposes import catalog_vision_statuses, profile_with_vision_status, purpose_defaults, supported_purposes
    _ensure_catalog(db_path)

    def _load():
        with connect(db_path) as conn:
            connections = [_decode_connection(row) for row in conn.execute("SELECT * FROM model_connections WHERE deleted_at IS NULL ORDER BY created_at, id")]
            profiles = _catalog_profiles(conn)
            row = conn.execute("SELECT default_model_profile_id, config_revision FROM agent_settings WHERE id = 1").fetchone()
            policy = conn.execute("SELECT payload_json FROM model_routing_policy WHERE id=1").fetchone()
            execution_profile = (json.loads(policy[0]) if policy else {}).get("roles", {}).get("execute") or row["default_model_profile_id"]
            defaults, purpose_version = purpose_defaults(conn)
            vision_records = catalog_vision_statuses(conn)
        return connections, profiles, row, policy, execution_profile, defaults, purpose_version, vision_records

    try:
        connections, profiles, row, policy, execution_profile, defaults, purpose_version, vision_records = _load()
    except sqlite3.OperationalError as exc:
        if "model_catalog_entries" not in str(exc):
            raise
        from ..db import init_db
        init_db(db_path)
        connections, profiles, row, policy, execution_profile, defaults, purpose_version, vision_records = _load()
    sources = {item["id"]: item for item in connections}
    default_profile = next((item for item in profiles if item["id"] == row["default_model_profile_id"]), None)
    routing_payload = json.loads(policy[0]) if policy else {}
    preferred_connection = routing_payload.get("service_connection_id") or (default_profile["connection_id"] if default_profile else None)
    service = next((item for item in connections if item["id"] == preferred_connection and item["enabled"]), None) or next((item for item in connections if item["enabled"]), None)
    if service and not routing_payload.get("service_connection_id"):
        # Add only this metadata key atomically; do not replace concurrent role edits.
        with connect(db_path) as conn:
            conn.execute("UPDATE model_routing_policy SET payload_json=json_set(payload_json, '$.service_connection_id', ?) WHERE id=1 AND json_extract(payload_json, '$.service_connection_id') IS NULL", (service["id"],))
    platform_catalog = platform_models.is_platform_db(db_path)
    for profile in profiles:
        source = sources[profile["connection_id"]]
        types, origin = model_output_types(profile, source)
        if "video" in types:
            profile["video_options"] = resolve_video_options(profile["model_name"], profile["parameters"], profile.get("discovery"), source["effective_base_url"], source["protocol"], personal=not platform_catalog)
        purpose_profile = profile_with_vision_status(profile, source, vision_records.get(profile["id"], {}))
        profile.update(
            output_types=types, output_types_source=origin, vision_status=purpose_profile["vision_status"],
            supported_purposes=supported_purposes(purpose_profile, source),
        )
    catalog = {"connections": [_public_connection(item, db_path) for item in connections], "profiles": profiles, "default_profile_id": row["default_model_profile_id"], "effective_execution_profile_id": execution_profile, "config_revision": row["config_revision"], "purpose_defaults": defaults, "purpose_version": purpose_version, "service_connection_id": service["id"] if service else None}
    return catalog if platform_catalog else platform_models.merge_platform_catalog(catalog)


def _subscription_fields(connection: dict[str, Any], db_path, *, required: bool) -> dict[str, Any]:
    db_path = resolve_db_path(db_path)
    generation = subscription.binding(db_path, connection["id"])
    if required and not generation:
        raise SecretStoreUnavailable("ChatGPT 订阅不可用，请登录或切回此连接绑定的账号。")
    return {"auth_kind": subscription.AUTH_KIND, "subscription_db_path": db_path,
            "credential_fingerprint": generation, "api_key_configured": False,
            "credential_status": "available" if generation else "unavailable"}


def get_service_connection(connection_id: str, db_path: str | Path | None = None) -> dict[str, Any]:
    if platform_models.is_platform_id(connection_id):
        return platform_models.resolve_platform_service(connection_id)
    _ensure_catalog(db_path)
    with connect(db_path) as conn:
        connection = _connection(conn, connection_id)
    if not connection["enabled"]:
        raise ValueError("连接已停用")
    fields = (_subscription_fields(connection, db_path, required=True)
              if connection.get("auth_kind") == subscription.AUTH_KIND else {})
    key = "" if fields else _secret(connection, "", db_path)[0]
    resolved = resolve_model_connection({"model_name": "", "model_base_url": connection["effective_base_url"], "model_protocol": connection["protocol"], "api_key": key})
    resolved.update(connection_id=connection_id, connection_revision=connection["revision"], secret_ref=connection["secret_ref"], detected_protocol=connection.get("detected_protocol"), connection_effective_base_url=connection["effective_base_url"])
    return resolved | fields


def get_profile_connection(profile_id: str | None = None, db_path: str | Path | None = None, selection: dict[str, Any] | None = None, *, resolve_credentials: bool = True, check_quota: bool = True) -> dict[str, Any]:
    """按档案或运行快照解析连接，独立返回视频选项；凭证不可用或快照失效时抛出异常。

    check_quota 为 False 时不检查平台模型额度，只用于查询、取消已提交的任务。
    """
    if selection is not None and not resolve_credentials:
        raise ValueError("恢复运行必须校验实际凭证，不能使用配置预览")
    _ensure_catalog(db_path)
    requested = dict(selection or {})
    with connect(db_path) as conn:
        profile_id = str(requested.get("profile_id") or profile_id or conn.execute("SELECT default_model_profile_id FROM agent_settings WHERE id = 1").fetchone()[0])
        # 用户没有自己的默认模型时回落到平台默认；平台档案 id 带前缀，回平台库解析。
        profile_id = profile_id or platform_models.platform_default_profile_id() or ""
        if platform_models.is_platform_id(profile_id):
            return platform_models.resolve_platform_profile(profile_id, selection, resolve_credentials, check_quota)
        profile = _profile(conn, profile_id)
        connection = _connection(conn, profile["connection_id"])
        if not profile["enabled"] or not connection["enabled"]:
            raise ValueError("所选模型或连接已停用，请明确选择其他模型")
        if requested.get("connection_id") and requested["connection_id"] != profile["connection_id"]:
            raise ValueError("运行快照中的模型连接不匹配")
        for kind, record in (("profile", profile), ("connection", connection)):
            version = requested.get(f"{kind}_revision")
            if version is not None:
                revision = int(version)
                version_row = conn.execute(f"SELECT payload_json FROM model_{kind}_versions WHERE {kind}_id = ? AND revision = ?", (record["id"], revision)).fetchone()
                if version_row is None:
                    raise ValueError("运行快照引用的模型版本不存在，无法恢复")
                restored = json.loads(version_row[0])
                if kind == "profile":
                    profile = restored
                else:
                    connection = restored
        if profile["connection_id"] != connection["id"]:
            raise ValueError("运行快照中的模型连接不匹配")
        config_revision = conn.execute("SELECT config_revision FROM agent_settings WHERE id = 1").fetchone()[0]
        live = _connection(conn, connection["id"])
    # Detection is runtime state, not configuration: use the live value only
    # while the wire-relevant fields still match the bound connection version.
    detected = None
    if normalize_model_protocol(connection["protocol"]) == "auto" and all(
        live.get(key) == connection.get(key) for key in ("effective_base_url", "protocol", "secret_ref")
    ):
        detected = normalize_detected_protocol(live.get("detected_protocol"))
    fields = (_subscription_fields(connection, db_path, required=resolve_credentials)
              if connection.get("secret_ref") == subscription.AUTH_KIND else {})
    if fields:
        api_key, source, warning, configured, status = "", "none", "", False, fields["credential_status"]
    elif resolve_credentials:
        api_key, source, warning = _secret(connection, profile["model_name"], db_path)
        configured, status = bool(api_key), "available" if api_key else "missing"
    else:
        api_key, source, warning, configured, status = _secret_preview(connection, profile["model_name"], db_path)
    credential_fingerprint = fields["credential_fingerprint"] if fields else hashlib.sha256(api_key.encode()).hexdigest()
    if requested.get("credential_fingerprint") and not hmac.compare_digest(requested["credential_fingerprint"], credential_fingerprint):
        raise SecretStoreUnavailable("运行绑定的模型凭证已改变，无法恢复原配置；请新建任务")
    # Restored runs retain their bound adapter; only new selections infer an Images adapter.
    profile_protocol = (requested.get("model_protocol") or connection["protocol"]) if selection is not None else model_protocol_for_profile(profile["model_name"], connection["protocol"], profile.get("capabilities"), connection["effective_base_url"])
    if fields:
        if (connection["effective_base_url"] != subscription.API_ROOT or profile_protocol != "responses"
                or live["secret_ref"] != subscription.AUTH_KIND):
            raise ValueError("ChatGPT 订阅连接配置无效，无法继续使用。")
    resolved = resolve_model_connection({"model_name": profile["model_name"], "model_base_url": connection["effective_base_url"], "model_protocol": profile_protocol, "api_key": api_key})
    if resolved["resolved_model_protocol"] == "images" or (
        detected and detected not in model_protocol_candidates(profile["model_name"], profile_protocol, connection["effective_base_url"])
    ):
        detected = None
    resolved.update(profile_id=profile["id"], connection_id=connection["id"], profile_revision=profile["revision"], connection_revision=connection["revision"], secret_ref=connection["secret_ref"], credential_fingerprint=credential_fingerprint, data_boundary=connection["data_boundary"], parameters={key: value for key, value in profile["parameters"].items() if key != "video"}, capabilities=profile["capabilities"], context_limit=profile["context_limit"], price_per_million_input=profile["price_per_million_input"], price_per_million_output=profile["price_per_million_output"], config_revision=config_revision, connection_configured_base_url=connection["base_url"], api_key_source=source if resolved["api_key"] else "none", secret_migration_warning=warning)
    resolved.update(connection_effective_base_url=connection["effective_base_url"], detected_protocol=detected, reasoning_effort=normalize_reasoning_effort(profile.get("reasoning_effort")))
    if "video" in model_output_types(profile, connection)[0]:
        resolved["video_options"] = resolve_video_options(profile["model_name"], profile["parameters"], profile.get("discovery"), connection["effective_base_url"], profile_protocol, personal=not platform_models.is_platform_db(db_path))
    resolved.update(api_key_configured=configured, credential_status=status, api_key_source=source)
    resolved.update(fields)
    if not resolve_credentials:
        resolved.pop("credential_fingerprint", None)
        resolved.pop("subscription_db_path", None)
    return resolved


def record_detected_protocol(connection: dict[str, Any], protocol: str, db_path: str | Path | None = None) -> bool:
    """Durably remember which protocol auto negotiation settled on for a connection.

    The write is guarded by the wire-relevant fields so a detection that raced
    with an edit of the address, key or protocol is discarded.
    """
    detected = normalize_detected_protocol(protocol)
    connection_id = str(connection.get("connection_id") or "")
    if not detected or not connection_id or normalize_model_protocol(connection.get("model_protocol")) != "auto":
        return False
    with connect(db_path) as conn:
        cursor = conn.execute(
            """UPDATE model_connections SET detected_protocol = ?
               WHERE id = ? AND protocol = 'auto' AND effective_base_url = ? AND secret_ref = ?
                 AND COALESCE(detected_protocol, '') != ?""",
            (detected, connection_id, connection.get("connection_effective_base_url", connection.get("model_base_url")) or "", connection.get("secret_ref") or "none", detected),
        )
        return cursor.rowcount > 0


def detected_protocol_recorder(connection: dict[str, Any], db_path: str | Path | None = None):
    """Callback for AutoNegotiatingModelProvider; None when the connection is not auto."""
    if not connection.get("connection_id") or normalize_model_protocol(connection.get("model_protocol")) != "auto":
        return None
    snapshot = dict(connection)
    from ..workspace import resolve_db_path

    db_path = resolve_db_path(db_path)

    def remember(protocol: str) -> None:
        record_detected_protocol(snapshot, protocol, db_path)

    return remember


def _candidate(value: str, connection_id: str, db_path, candidates: list[str]) -> str:
    reference = settings.create_model_api_key(value, connection_id, db_path)
    candidates.append(reference)
    if not hmac.compare_digest(settings.get_secret(reference, db_path), value):
        raise SecretStoreUnavailable("新凭证写入校验失败，原配置已保留")
    return reference


def _check_revision(record: dict[str, Any], values: dict[str, Any]) -> None:
    if values.get("expected_revision") is not None and int(values["expected_revision"]) != record["revision"]:
        raise settings.AgentSettingsConflict("配置已在其他页面更新，请重新读取后保存")


def _bridge(conn, db_path, candidates: list[str]) -> None:
    row = dict(conn.execute("SELECT * FROM agent_settings WHERE id = 1").fetchone())
    if not row["default_model_profile_id"]:
        conn.execute("UPDATE agent_settings SET config_revision = config_revision + 1 WHERE id = 1")
        return
    profile = _profile(conn, row["default_model_profile_id"])
    connection = _connection(conn, profile["connection_id"])
    reference = connection["secret_ref"]
    legacy_reference = f"legacy:{row['connection_id']}"
    if row.get("model_api_key") and not row.get("model_secret_ref") and reference != legacy_reference:
        # Switching defaults or replacing a pending key must preserve the old
        # version first. Never point its legacy reference at the new credential.
        if not conn.execute("SELECT 1 FROM model_credential_aliases WHERE reference = ?", (legacy_reference,)).fetchone():
            preserved = _candidate(row["model_api_key"], row["connection_id"], db_path, candidates)
            conn.execute("INSERT INTO model_credential_aliases (reference, secret_ref) VALUES (?, ?)", (legacy_reference, preserved))
        conn.execute("UPDATE agent_settings SET model_api_key = '' WHERE id = 1")
    # Keep a pending old key until its safe migration has actually completed.
    if reference.startswith("legacy:"):
        reference = ""
    conn.execute("""UPDATE agent_settings SET connection_id = ?, model_name = ?, model_base_url = ?,
                   model_protocol = ?, model_secret_ref = ?, config_revision = config_revision + 1 WHERE id = 1""", (connection["id"], profile["model_name"], connection["base_url"], connection["protocol"], reference))


def _mutate(action: str, values: dict[str, Any], db_path, operation: Callable) -> Any:
    _ensure_catalog(db_path)
    with settings._settings_lock(db_path):
        candidates: list[str] = []
        request_id = str(values.get("request_id") or "").strip()
        fingerprint_values = {key: value for key, value in values.items() if key not in {"request_id", "expected_revision"}}
        fingerprint = settings._request_fingerprint(values) if action == "save_default_settings" else hashlib.sha256(_json({"action": action, "values": fingerprint_values}).encode()).hexdigest()
        replay = False
        try:
            with connect(db_path) as conn:
                conn.execute("BEGIN IMMEDIATE")
                if request_id:
                    previous = conn.execute("SELECT payload_fingerprint FROM model_settings_requests WHERE request_id = ?", (request_id,)).fetchone()
                    if previous:
                        if not hmac.compare_digest(previous[0], fingerprint):
                            raise settings.AgentSettingsConflict("同一保存请求已用于不同内容，请重新保存")
                        replay = True
                if not replay:
                    result = operation(conn, candidates)
                    _bridge(conn, db_path, candidates)
                    revision = conn.execute("SELECT config_revision FROM agent_settings WHERE id = 1").fetchone()[0]
                    conn.execute("UPDATE agent_settings SET last_save_request_id = ? WHERE id = 1", (request_id,))
                    if request_id:
                        conn.execute("INSERT INTO model_settings_requests (request_id, payload_fingerprint, saved_revision) VALUES (?, ?, ?)", (request_id, fingerprint, revision))
        except Exception:
            for reference in candidates:
                settings._discard_candidate(reference, db_path)
            raise
        return get_model_catalog(db_path) if replay else result


def _write_connection(conn, record: dict[str, Any]) -> None:
    record = {**record, "detected_protocol": normalize_detected_protocol(record.get("detected_protocol"))}
    conn.execute("""INSERT INTO model_connections (id, name, base_url, effective_base_url, protocol, secret_ref, data_boundary, enabled, revision, detected_protocol)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, base_url=excluded.base_url,
        effective_base_url=excluded.effective_base_url, protocol=excluded.protocol, secret_ref=excluded.secret_ref,
        data_boundary=excluded.data_boundary, enabled=excluded.enabled, revision=excluded.revision,
        detected_protocol=excluded.detected_protocol, updated_at=CURRENT_TIMESTAMP""", tuple(record[key] for key in ("id", "name", "base_url", "effective_base_url", "protocol", "secret_ref", "data_boundary", "enabled", "revision", "detected_protocol")))
    _version(conn, "connection", _connection(conn, record["id"]))


def ensure_chatgpt_connection(account_id: str, label: str, db_path: Path) -> None:
    """Register a workspace-local service. Its secret_ref is a marker, not a key."""
    if not subscription.local_enabled():
        raise ValueError("ChatGPT 订阅登录仅支持本机运行。")
    _ensure_catalog(db_path)
    with connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT secret_ref FROM model_connections WHERE id=?", (account_id,)).fetchone()
        if row is not None:
            if row["secret_ref"] != subscription.AUTH_KIND:
                raise ValueError("ChatGPT 连接标识冲突")
            return
        _write_connection(conn, {"id": account_id, "name": label, "base_url": subscription.API_ROOT,
                                  "effective_base_url": subscription.API_ROOT, "protocol": "responses",
                                  "secret_ref": subscription.AUTH_KIND, "data_boundary": account_id,
                                  "enabled": True, "revision": 1})


def _create_connection_records(conn, values, db_path, candidates):
    connection_id = str(uuid4())
    protocol = normalize_model_protocol(values.get("protocol", values.get("model_protocol")))
    base = str(values.get("base_url", values.get("model_base_url", "")) or "").strip()
    root = normalize_api_root(base, resolve_model_protocol(str(values.get("model_name") or ""), protocol, base))
    key = str(values.get("api_key") or "").strip()
    reference = _candidate(key, connection_id, db_path, candidates) if key and resolve_model_protocol(str(values.get("model_name") or ""), protocol, root) != "ollama" else "none"
    record = {"id": connection_id, "name": str(values.get("name") or "模型连接").strip(), "base_url": base, "effective_base_url": root, "protocol": protocol, "secret_ref": reference, "data_boundary": str(values.get("data_boundary") or connection_id), "enabled": bool(values.get("enabled", True)), "revision": 1}
    _write_connection(conn, record)
    if values.get("model_name") is not None:
        profile = {"id": str(uuid4()), "connection_id": connection_id, "revision": 1, **_validated_profile({"model_name": values["model_name"]})}
        _write_profile(conn, profile)
    return record


def create_model_connection(values: dict[str, Any], db_path: str | Path | None = None) -> dict[str, Any]:
    def operation(conn, candidates):
        return _public_connection(_create_connection_records(conn, values, db_path, candidates), db_path)
    return _mutate("create_connection", values, db_path, operation)


def _updated_connection(conn, connection_id, values, db_path, candidates, model_name=""):
    current = _connection(conn, connection_id)
    if current.get("auth_kind") == subscription.AUTH_KIND:
        raise ValueError("请在 ChatGPT 订阅设置中管理此连接")
    if current.get("deleted_at"):
        raise ValueError("服务已删除，请重新添加服务")
    _check_revision(current, values)
    key = str(values.get("api_key") or "").strip()
    old_key, _, _ = _secret(current, model_name, db_path) if not key else ("", "none", "")
    draft = {"model_name": model_name, "model_base_url": values.get("base_url", values.get("model_base_url", current["effective_base_url"])), "model_protocol": values.get("protocol", values.get("model_protocol", current["protocol"])), "api_key": key}
    resolved = resolve_model_connection(draft, saved={"model_name": model_name, "model_base_url": current["effective_base_url"], "model_protocol": current["protocol"], "api_key": old_key})
    reference = current["secret_ref"]
    if key and resolved["api_key"]:
        reference = _candidate(key, connection_id, db_path, candidates)
    elif not resolved["api_key"]:
        reference = "none"
    updated = {**current, "name": str(values.get("name", current["name"])).strip(), "base_url": str(values.get("base_url", values.get("model_base_url", current["base_url"])) or "").strip(), "effective_base_url": resolved["model_base_url"], "protocol": resolved["model_protocol"], "secret_ref": reference, "data_boundary": str(values.get("data_boundary", current["data_boundary"])), "enabled": bool(values.get("enabled", current["enabled"])), "revision": current["revision"] + 1}
    # A remembered negotiation result only describes the old address/key/protocol.
    if updated["protocol"] != "auto" or any(updated[key] != current[key] for key in ("base_url", "effective_base_url", "protocol", "secret_ref")):
        updated["detected_protocol"] = None
    default_id = conn.execute("SELECT default_model_profile_id FROM agent_settings WHERE id = 1").fetchone()[0]
    if not updated["enabled"] and default_id and _profile(conn, default_id)["connection_id"] == connection_id:
        raise ValueError("请先选择其他默认模型，再停用当前默认连接")
    if not updated["enabled"]:
        from .model_purposes import protect_purpose_defaults
        protect_purpose_defaults(conn, connection_id=connection_id)
    if updated["protocol"] != current["protocol"]:
        from .model_purposes import catalog_vision_statuses, profile_with_vision_status, purpose_defaults, supported_purposes
        defaults, _ = purpose_defaults(conn)
        for kind, profile_id in defaults.items():
            if profile_id and not profile_id.startswith("platform:"):
                profile = _profile(conn, profile_id)
                if kind == "vision":
                    profile = profile_with_vision_status(profile, updated, catalog_vision_statuses(conn, profile_id).get(profile_id, {}), load_model_metadata=True)
                if profile["connection_id"] == connection_id and kind not in supported_purposes(profile, updated):
                    raise ValueError("此连接包含默认用途模型，请先更换默认模型再修改协议")
    _write_connection(conn, updated)
    if key or updated["effective_base_url"] != current["effective_base_url"] or updated["protocol"] != current["protocol"]:
        # Image availability is specific to a service/account. Replacement
        # credentials or gateways must not inherit an old service's denial.
        for row in conn.execute("SELECT * FROM model_profiles WHERE connection_id=? AND deleted_at IS NULL", (connection_id,)).fetchall():
            profile = _decode_profile(row)
            if profile["capabilities"]["image_generation"] != "unknown":
                profile["capabilities"]["image_generation"] = "unknown"
                _write_profile(conn, {**profile, "revision": profile["revision"] + 1})
    return updated


def update_model_connection(connection_id: str, values: dict[str, Any], db_path: str | Path | None = None) -> dict[str, Any]:
    def operation(conn, candidates):
        return _public_connection(_updated_connection(conn, connection_id, values, db_path, candidates), db_path)
    return _mutate(f"update_connection:{connection_id}", values, db_path, operation)


def _validated_profile(values, current=None):
    result = {**(current or {}), **{key: value for key, value in values.items() if key not in {"expected_revision", "request_id"}}}
    model_name = str(result.get("model_name") or "").strip()
    if not model_name:
        raise ValueError("模型名称不能为空")
    parameters = dict(result.get("parameters") or {})
    if set(parameters) - {"temperature", "max_output_tokens", "video"}:
        raise ValueError("模型参数仅支持 temperature、max_output_tokens 和 video")
    video = parameters.pop("video", None)
    if video is not None and video != {}:
        parameters["video"] = validate_video_override(video)
    if "temperature" in parameters and (isinstance(parameters["temperature"], bool) or not isinstance(parameters["temperature"], (int, float)) or not math.isfinite(parameters["temperature"]) or not 0 <= parameters["temperature"] <= 2):
        raise ValueError("temperature 需要在 0 到 2 之间")
    if "max_output_tokens" in parameters and (isinstance(parameters["max_output_tokens"], bool) or not isinstance(parameters["max_output_tokens"], int) or parameters["max_output_tokens"] <= 0):
        raise ValueError("max_output_tokens 需要为正整数")
    capabilities = {name: "unknown" for name in _CAPABILITY_NAMES} | dict(result.get("capabilities") or {})
    if set(capabilities) - set((*_CAPABILITY_NAMES, "chat", "video_generation")) or any(value not in {"supported", "unsupported", "unknown"} for value in capabilities.values()):
        raise ValueError("模型能力需要为 supported、unsupported 或 unknown")
    context_limit = result.get("context_limit")
    if context_limit is not None and (isinstance(context_limit, bool) or not isinstance(context_limit, int) or context_limit <= 0):
        raise ValueError("context_limit 需要为正整数或空值")
    for key in ("price_per_million_input", "price_per_million_output"):
        price = result.get(key)
        if price is not None and (isinstance(price, bool) or not isinstance(price, (float, int)) or not math.isfinite(price) or price < 0):
            raise ValueError("模型价格需要为非负数或空值")
    effort = result.get("reasoning_effort")
    if effort is not None and (not isinstance(effort, str) or effort.strip().lower() not in REASONING_EFFORTS):
        raise ValueError("reasoning_effort 需要为 low、medium、high 或空值")
    return {"model_name": model_name, "name": str(result.get("name") or model_name), "enabled": bool(result.get("enabled", True)), "parameters": parameters, "capabilities": capabilities, "context_limit": context_limit, "price_per_million_input": result.get("price_per_million_input"), "price_per_million_output": result.get("price_per_million_output"), "reasoning_effort": normalize_reasoning_effort(effort)}


def _write_profile(conn, record):
    conn.execute("""INSERT INTO model_profiles (id, connection_id, model_name, name, enabled, revision, parameters_json, capabilities_json, context_limit, price_per_million_input, price_per_million_output, reasoning_effort)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET model_name=excluded.model_name,
        name=excluded.name, enabled=excluded.enabled, revision=excluded.revision, parameters_json=excluded.parameters_json,
        capabilities_json=excluded.capabilities_json, context_limit=excluded.context_limit, price_per_million_input=excluded.price_per_million_input,
        price_per_million_output=excluded.price_per_million_output, reasoning_effort=excluded.reasoning_effort, updated_at=CURRENT_TIMESTAMP""",
        (record["id"], record["connection_id"], record["model_name"], record["name"], record["enabled"], record["revision"], _json(record["parameters"]), _json(record["capabilities"]), record["context_limit"], record["price_per_million_input"], record["price_per_million_output"], normalize_reasoning_effort(record.get("reasoning_effort"))))
    _version(conn, "profile", _profile(conn, record["id"]))


def _subscription_profile(conn, connection, profile):
    if connection.get("auth_kind") != subscription.AUTH_KIND:
        return profile

    entry = discovered_entry(conn, connection["id"], connection["revision"], profile["model_name"])
    if not entry:
        raise ValueError("请先刷新 ChatGPT 订阅模型目录，再选择其中的模型。")
    return {**profile, "parameters": {}, "reasoning_effort": None,
            "price_per_million_input": None, "price_per_million_output": None,
            "capabilities": {"chat": "supported", "streaming": "supported", "tools": "supported",
                             "vision": "unsupported", "image_generation": "unsupported",
                             "video_generation": "unsupported"}}


def add_model_profile(values: dict[str, Any], db_path: str | Path | None = None) -> dict[str, Any]:
    def operation(conn, _candidates):
        connection = _connection(conn, str(values.get("connection_id") or ""))
        if not connection["enabled"]:
            raise ValueError("连接已停用")
        record = {"id": str(uuid4()), "connection_id": connection["id"], "revision": 1, **_subscription_profile(conn, connection, _validated_profile(values))}
        _write_profile(conn, record)
        return _profile(conn, record["id"])
    return _mutate("add_profile", values, db_path, operation)


def ensure_service_model_profile(connection_id: str, values: dict[str, Any], db_path: str | Path | None = None) -> dict[str, Any]:
    """Reuse a saved model or materialize a service model without changing defaults."""
    def operation(conn, _candidates):
        connection = _connection(conn, connection_id)
        _check_revision(connection, values)
        if not connection["enabled"]:
            raise ValueError("连接已停用")
        model_name = _validated_profile(values)["model_name"]
        matches = [_decode_profile(row) for row in conn.execute(
            "SELECT * FROM model_profiles WHERE connection_id = ? AND model_name = ? AND deleted_at IS NULL ORDER BY created_at, id",
            (connection_id, model_name),
        )]
        existing = next((profile for profile in matches if profile["enabled"]), None)
        if existing:
            return _with_discovery(existing, discovered_entry(conn, connection_id, connection["revision"], model_name))
        if matches:
            raise ValueError("此模型已停用，请在模型设置中启用")
        record = {"id": str(uuid4()), "connection_id": connection_id, "revision": 1, **_subscription_profile(conn, connection, _validated_profile({"model_name": model_name}))}
        _write_profile(conn, record)
        return _profile(conn, record["id"])
    return _mutate(f"ensure_service_profile:{connection_id}", values, db_path, operation)


def update_model_profile(profile_id: str, values: dict[str, Any], db_path: str | Path | None = None) -> dict[str, Any]:
    """按档案版本更新用户设置，并基于当前目录校验默认用途是否仍然可用。"""
    def operation(conn, _candidates):
        current = _saved_profile(conn, profile_id)
        if current.get("deleted_at"):
            raise ValueError("模型档案已删除")
        _check_revision(current, values)
        if "connection_id" in values and values["connection_id"] != current["connection_id"]:
            raise ValueError("模型档案不能改绑其他连接，请新建档案")
        changes = dict(values)
        if changes.get("capabilities") is not None:
            changes["capabilities"] = {**current["capabilities"], **changes["capabilities"]}
        elif "capabilities" in changes:
            changes.pop("capabilities")
        if changes.get("model_name", current["model_name"]) != current["model_name"] and "image_generation" not in (values.get("capabilities") or {}):
            changes["capabilities"] = {**current["capabilities"], **changes.get("capabilities", {}), "image_generation": "unknown"}
        source = _connection(conn, current["connection_id"])
        record = {**current, **_subscription_profile(conn, source, _validated_profile(changes, current)), "revision": current["revision"] + 1}
        if not record["enabled"] and conn.execute("SELECT default_model_profile_id FROM agent_settings WHERE id=1").fetchone()[0] == profile_id:
            raise ValueError("请先选择其他默认模型，再停用当前默认模型")
        from .model_purposes import catalog_vision_statuses, profile_with_vision_status, protect_purpose_defaults, purpose_defaults, supported_purposes
        if not record["enabled"]:
            protect_purpose_defaults(conn, profile_id=profile_id)
        defaults, _ = purpose_defaults(conn)
        purpose_record = _with_discovery(record, discovered_entry(conn, source["id"], source["revision"], record["model_name"]))
        if defaults["vision"] == profile_id:
            purpose_record = profile_with_vision_status(purpose_record, source, catalog_vision_statuses(conn, profile_id).get(profile_id, {}), load_model_metadata=True)
        for kind, selected in defaults.items():
            if selected == profile_id and kind not in supported_purposes(purpose_record, source):
                raise ValueError("此模型正用于默认用途，请先更换默认模型再修改能力")
        _write_profile(conn, record)
        return _profile(conn, profile_id)
    return _mutate(f"update_profile:{profile_id}", values, db_path, operation)


def set_default_model_profile(profile_id: str, values: dict[str, Any] | None = None, db_path: str | Path | None = None) -> dict[str, Any]:
    def operation(conn, _candidates):
        profile = _profile(conn, profile_id)
        connection = _connection(conn, profile["connection_id"])
        if profile.get("deleted_at") or not profile["enabled"] or not connection["enabled"]:
            raise ValueError("所选模型或连接已停用")
        if connection.get("auth_kind") == subscription.AUTH_KIND:
            raise ValueError("请在使用规则中将 ChatGPT 订阅设为聊天模型。")
        row = conn.execute("SELECT config_revision FROM agent_settings WHERE id=1").fetchone()
        if (values or {}).get("expected_revision") is not None and int(values["expected_revision"]) != row[0]:
            raise settings.AgentSettingsConflict("默认模型已更新，请重新读取")
        from .model_purposes import purpose_defaults, supported_purposes, model_output_types
        types, _ = model_output_types(profile, connection)
        if types == ["video"]:
            raise ValueError("视频模型请在使用规则中设为视频默认模型")
        defaults, _ = purpose_defaults(conn)
        kinds = supported_purposes(profile, connection)
        for kind in kinds:
            if kind != "vision":
                defaults[kind] = profile_id
        # Keep legacy clients in sync with the same per-purpose rules.
        payload = json.loads(conn.execute("SELECT payload_json FROM model_routing_policy WHERE id=1").fetchone()[0])
        payload["purpose_defaults"] = defaults
        conn.execute("UPDATE model_routing_policy SET version=version+1, payload_json=? WHERE id=1", (_json(payload),))
        conn.execute("UPDATE agent_settings SET default_model_profile_id=? WHERE id=1", (profile_id,))
        return profile
    _mutate(f"set_default:{profile_id}", values or {}, db_path, operation)
    return get_model_catalog(db_path)


def archive_model_connection(connection_id: str, values: dict[str, Any] | None = None, db_path: str | Path | None = None) -> dict[str, Any]:
    update_model_connection(connection_id, {**(values or {}), "enabled": False}, db_path)
    return get_model_catalog(db_path)


def remove_model_connection(connection_id: str, values: dict[str, Any], db_path: str | Path | None = None) -> dict[str, Any]:
    """Remove a service from selection while retaining historical model bindings."""
    def operation(conn, _candidates):
        current = _connection(conn, connection_id)
        if current.get("auth_kind") == subscription.AUTH_KIND:
            raise ValueError("请在 ChatGPT 订阅设置中退出登录")
        _check_revision(current, values)
        default_id = conn.execute("SELECT default_model_profile_id FROM agent_settings WHERE id=1").fetchone()[0]
        if default_id and _profile(conn, default_id)["connection_id"] == connection_id:
            raise ValueError("请先切换默认模型，再删除此服务")
        from .model_purposes import protect_purpose_defaults
        protect_purpose_defaults(conn, connection_id=connection_id)
        # Do not resolve credentials: unavailable keychains must not prevent cleanup.
        conn.execute("UPDATE model_connections SET enabled=0, deleted_at=CURRENT_TIMESTAMP, revision=revision+1, updated_at=CURRENT_TIMESTAMP WHERE id=?", (connection_id,))
        _version(conn, "connection", _connection(conn, connection_id))
        policy = conn.execute("SELECT payload_json FROM model_routing_policy WHERE id=1").fetchone()
        payload = json.loads(policy[0])
        if payload.get("service_connection_id") == connection_id:
            payload.pop("service_connection_id")
        conn.execute("UPDATE model_routing_policy SET version=version+1, payload_json=? WHERE id=1", (_json(payload),))
    _mutate(f"remove_connection:{connection_id}", values, db_path, operation)
    return get_model_catalog(db_path)


def remove_model_profile(profile_id: str, values: dict[str, Any], db_path: str | Path | None = None) -> dict[str, Any]:
    """软删除单个模型档案，保留历史调用绑定并防止误删默认模型。"""
    def operation(conn, _candidates):
        current = _saved_profile(conn, profile_id)
        if current.get("deleted_at"):
            raise ValueError("模型档案已删除")
        _check_revision(current, values)
        default_id = conn.execute("SELECT default_model_profile_id FROM agent_settings WHERE id=1").fetchone()[0]
        if default_id == profile_id:
            raise ValueError("请先切换默认模型，再删除此模型")
        from .model_purposes import protect_purpose_defaults
        protect_purpose_defaults(conn, profile_id=profile_id)
        conn.execute(
            "UPDATE model_profiles SET enabled=0, deleted_at=CURRENT_TIMESTAMP, revision=revision+1, updated_at=CURRENT_TIMESTAMP WHERE id=?",
            (profile_id,),
        )
        _version(conn, "profile", _profile(conn, profile_id))
    _mutate(f"remove_profile:{profile_id}", values, db_path, operation)
    return get_model_catalog(db_path)


def save_default_agent_settings(values: dict[str, Any], db_path: str | Path | None = None) -> dict[str, Any]:
    def operation(conn, candidates):
        if "default_kernel" in values and values["default_kernel"] not in {"tuantuan", "dsh"}:
            raise ValueError("内核类型无效")
        row = dict(conn.execute("SELECT * FROM agent_settings WHERE id=1").fetchone())
        if values.get("expected_revision") is not None and int(values["expected_revision"]) != row["config_revision"]:
            raise settings.AgentSettingsConflict("设置已在其他页面更新，请重新读取后保存")
        created = False
        if not row["default_model_profile_id"] and str(values.get("model_name") or "").strip():
            connection = _create_connection_records(conn, values, db_path, candidates)
            profile_id = conn.execute("SELECT id FROM model_profiles WHERE connection_id = ?", (connection["id"],)).fetchone()[0]
            conn.execute("UPDATE agent_settings SET default_model_profile_id = ? WHERE id = 1", (profile_id,))
            row["default_model_profile_id"] = profile_id
            created = True
        if not row["default_model_profile_id"]:
            for field in settings._SAVE_FIELDS:
                if field in values and field not in {"model_name", "model_base_url", "model_protocol"}:
                    conn.execute(f"UPDATE agent_settings SET {field} = ? WHERE id = 1", (values[field],))
            return None
        profile = _saved_profile(conn, row["default_model_profile_id"])
        if "model_name" in values and not str(values["model_name"] or "").strip():
            raise ValueError("模型名称不能为空")
        if not str(values.get("api_key") or "").strip():
            old_connection = _connection(conn, profile["connection_id"])
            old_key, _, warning = _secret(old_connection, profile["model_name"], db_path)
            if old_connection["secret_ref"] == settings._ENVIRONMENT_REF and not old_key:
                raise SecretStoreUnavailable(warning)
        connection_changes = {key: values[key] for key in ("model_base_url", "model_protocol", "api_key") if key in values}
        if not created and connection_changes and (values.get("api_key") or any(values.get(key) != row[key] for key in ("model_base_url", "model_protocol") if key in values)):
            _updated_connection(conn, profile["connection_id"], connection_changes, db_path, candidates, str(values.get("model_name", profile["model_name"])))
            profile = _saved_profile(conn, profile["id"])
        if "model_name" in values and values["model_name"] != profile["model_name"]:
            profile = {**profile, **_validated_profile({"model_name": values["model_name"], "capabilities": {**profile["capabilities"], "image_generation": "unknown"}}, profile), "revision": profile["revision"] + 1}
            _write_profile(conn, profile)
        for field in settings._SAVE_FIELDS:
            if field in {"model_name", "model_base_url", "model_protocol"} or field not in values:
                continue
            value = int(values[field]) if field in settings._MEMORY_FIELDS else values[field]
            conn.execute(f"UPDATE agent_settings SET {field}=? WHERE id=1", (value,))
        return profile
    _mutate("save_default_settings", {key: value for key, value in values.items() if key in {*settings._SAVE_FIELDS, "api_key", "expected_revision", "request_id"}}, db_path, operation)
    return public_default_agent_settings(db_path)


def _assemble_public_settings(
    row: dict[str, Any],
    profile: dict[str, Any],
    connection: dict[str, Any],
    db_path: str | Path | None,
) -> dict[str, Any]:
    from ..models.auto_negotiating import get_negotiated_model_protocol

    try:
        key, source, warning, configured, status = _secret_preview(connection, profile["model_name"], db_path)
    except SecretStoreUnavailable as exc:
        key, source, warning, configured, status = "", "none", str(exc), False, "unavailable"
    effective = resolve_model_connection({"model_name": profile["model_name"], "model_base_url": connection["effective_base_url"], "model_protocol": model_protocol_for_profile(profile["model_name"], connection["protocol"]), "api_key": key})
    detected = normalize_detected_protocol(connection.get("detected_protocol")) if normalize_model_protocol(connection["protocol"]) == "auto" else None
    if effective["resolved_model_protocol"] == "images":
        detected = None
    actual = get_negotiated_model_protocol(effective["model_name"], effective["model_protocol"], effective["model_base_url"], effective["api_key"]) or detected

    result = {name: value for name, value in row.items() if name not in {"model_api_key", "model_secret_ref", "model_config_initialized"}}
    for field in settings._MEMORY_FIELDS:
        result[field] = bool(result[field])
    result.update(model_name=profile["model_name"], model_base_url=connection["base_url"], configured_model_base_url=connection["base_url"], model_protocol=connection["protocol"],
        profile_id=profile["id"], connection_id=connection["id"], profile_revision=profile["revision"], connection_revision=connection["revision"],
        predicted_model_protocol=effective["resolved_model_protocol"], resolved_model_protocol=actual or effective["resolved_model_protocol"], detected_model_protocol=actual,
        model_protocol_label=connection_protocol_label(connection["protocol"], actual, profile["model_name"], effective["model_base_url"]),
        api_key_configured=configured, credential_status=status, api_key_source=source if configured else "none", secret_storage=secret_backend_name(), secret_storage_writable=secret_storage_writable(), secret_migration_warning=warning)
    return result


def _fallback_public_settings(row: dict[str, Any]) -> dict[str, Any]:
    result = settings._settings_fallback(settings.get_settings())
    result.update({key: row[key] for key in settings._SAVE_FIELDS})
    for field in settings._MEMORY_FIELDS:
        result[field] = bool(result[field])
    result.update(configured_model_base_url=row["model_base_url"], config_revision=row["config_revision"], last_save_request_id=row.get("last_save_request_id", ""), profile_id=None, connection_id="", api_key_configured=False, api_key_source="none")
    return result


def _settings_row_signature(row: dict[str, Any], joined: Any, env_sig: tuple[Any, ...]) -> tuple[Any, ...]:
    public_fields = tuple(
        (key, row[key])
        for key in sorted(row)
        if key not in {"model_api_key", "model_secret_ref", "model_config_initialized", "updated_at"}
    )
    return (
        public_fields,
        joined["_p_id"],
        joined["_p_model_name"],
        joined["_p_revision"],
        joined["_c_id"],
        joined["_c_revision"],
        joined["_c_detected_protocol"],
        joined["_c_secret_ref"],
        env_sig,
    )


def public_default_agent_settings(db_path: str | Path | None = None) -> dict[str, Any]:
    from ..models.auto_negotiating import protocol_cache_version

    resolved = resolve_db_path(db_path)
    key = str(resolved.resolve())
    env_sig = (secret_backend_name(), secret_storage_writable(), env("TUANTUAN_DEPLOYMENT_MODE", "local"), protocol_cache_version())
    with settings._settings_lock(db_path):
        ident = _catalog_file_identity(resolved)
        write_ver = db_domain_version("settings", resolved)
        cached = _PUBLIC_SETTINGS_CACHE.get(key)
        # Tier 1：文件身份、库写版本号与环境签名均未变且非动态凭据时直接命中内存。
        if (
            cached is not None
            and cached["static_secret"]
            and ident is not None
            and cached["ident"] == ident
            and cached["write_ver"] == write_ver
            and cached["env_sig"] == env_sig
        ):
            return dict(cached["value"])

        # Tier 2：仅用单次只读 JOIN 查询核对行与版本，避免无关表写入后重开 5 次连接。
        with connect(db_path) as conn:
            joined = conn.execute(
                """
                SELECT s.*,
                       p.id AS _p_id, p.connection_id AS _p_connection_id,
                       p.model_name AS _p_model_name, p.name AS _p_name,
                       p.enabled AS _p_enabled, p.revision AS _p_revision,
                       p.parameters_json AS _p_parameters_json,
                       p.capabilities_json AS _p_capabilities_json,
                       p.context_limit AS _p_context_limit,
                       p.price_per_million_input AS _p_price_per_million_input,
                       p.price_per_million_output AS _p_price_per_million_output,
                       p.reasoning_effort AS _p_reasoning_effort,
                       p.created_at AS _p_created_at, p.updated_at AS _p_updated_at,
                       c.id AS _c_id, c.name AS _c_name, c.base_url AS _c_base_url,
                       c.effective_base_url AS _c_effective_base_url,
                       c.protocol AS _c_protocol, c.detected_protocol AS _c_detected_protocol,
                       c.secret_ref AS _c_secret_ref, c.data_boundary AS _c_data_boundary,
                       c.enabled AS _c_enabled, c.deleted_at AS _c_deleted_at,
                       c.revision AS _c_revision,
                       c.created_at AS _c_created_at, c.updated_at AS _c_updated_at,
                       EXISTS(SELECT 1 FROM model_routing_policy WHERE id = 1) AS _has_routing_policy
                FROM agent_settings s
                LEFT JOIN model_profiles p ON p.id = s.default_model_profile_id
                LEFT JOIN model_connections c ON c.id = p.connection_id
                WHERE s.id = 1
                """
            ).fetchone()
        if joined is None:
            raise ValueError("模型设置尚未初始化")
        needs_ensure = (
            not joined["model_config_initialized"]
            or not joined["connection_id"]
            or not joined["_has_routing_policy"]
            or (bool(joined["model_api_key"]) and not joined["model_secret_ref"])
            or (not joined["_p_id"] and bool(str(joined["model_name"] or "").strip()))
            or (bool(joined["default_model_profile_id"]) and not joined["_p_id"])
            or (bool(joined["_p_id"]) and not joined["_c_id"])
        )
        needs_display_fix = display_name(str(joined["display_name"] or "")) != joined["display_name"]
        if needs_ensure or needs_display_fix:
            _ensure_catalog(db_path)
            row = settings._row(db_path)
            if display_name(str(row.get("display_name") or "")) != row.get("display_name"):
                row["display_name"] = display_name(str(row.get("display_name") or ""))
                with connect(db_path) as conn:
                    conn.execute("UPDATE agent_settings SET display_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1", (row["display_name"],))
            if not row["default_model_profile_id"]:
                return _fallback_public_settings(row)
            with connect(db_path) as conn:
                profile = _profile(conn, row["default_model_profile_id"])
                connection = _connection(conn, profile["connection_id"])
            result = _assemble_public_settings(row, profile, connection, db_path)
            secret_ref = str(connection.get("secret_ref") or "none")
            static_secret = secret_ref not in {settings._ENVIRONMENT_REF, subscription.AUTH_KIND, ""} and not secret_ref.startswith(("memory:", "legacy:"))
            new_ident = _catalog_file_identity(resolved)
            if static_secret and new_ident is not None:
                _store_public_settings_cache(key, {
                    "ident": new_ident,
                    "write_ver": db_domain_version("settings", resolved),
                    "env_sig": env_sig,
                    "row_sig": None,
                    "static_secret": True,
                    "value": dict(result),
                })
            return result

        row = {col: joined[col] for col in joined.keys() if not col.startswith(("_p_", "_c_", "_has_"))}
        if not row["default_model_profile_id"]:
            return _fallback_public_settings(row)

        secret_ref = str(joined["_c_secret_ref"] or "none")
        static_secret = secret_ref not in {settings._ENVIRONMENT_REF, subscription.AUTH_KIND, ""} and not secret_ref.startswith(("memory:", "legacy:"))
        row_sig = _settings_row_signature(row, joined, env_sig)
        new_ident = _catalog_file_identity(resolved)
        current_write_ver = db_domain_version("settings", resolved)
        if static_secret and cached is not None and cached["static_secret"] and cached.get("row_sig") == row_sig:
            cached["ident"] = new_ident
            cached["write_ver"] = current_write_ver
            return dict(cached["value"])

        profile = _decode_profile({
            "id": joined["_p_id"],
            "connection_id": joined["_p_connection_id"],
            "model_name": joined["_p_model_name"],
            "name": joined["_p_name"],
            "enabled": joined["_p_enabled"],
            "revision": joined["_p_revision"],
            "parameters_json": joined["_p_parameters_json"],
            "capabilities_json": joined["_p_capabilities_json"],
            "context_limit": joined["_p_context_limit"],
            "price_per_million_input": joined["_p_price_per_million_input"],
            "price_per_million_output": joined["_p_price_per_million_output"],
            "reasoning_effort": joined["_p_reasoning_effort"],
            "created_at": joined["_p_created_at"],
            "updated_at": joined["_p_updated_at"],
        })
        connection = _decode_connection({
            "id": joined["_c_id"],
            "name": joined["_c_name"],
            "base_url": joined["_c_base_url"],
            "effective_base_url": joined["_c_effective_base_url"],
            "protocol": joined["_c_protocol"],
            "detected_protocol": joined["_c_detected_protocol"],
            "secret_ref": joined["_c_secret_ref"],
            "data_boundary": joined["_c_data_boundary"],
            "enabled": joined["_c_enabled"],
            "deleted_at": joined["_c_deleted_at"],
            "revision": joined["_c_revision"],
            "created_at": joined["_c_created_at"],
            "updated_at": joined["_c_updated_at"],
        })
        result = _assemble_public_settings(row, profile, connection, db_path)
        if static_secret and new_ident is not None:
            _store_public_settings_cache(key, {
                "ident": new_ident,
                "write_ver": current_write_ver,
                "env_sig": env_sig,
                "row_sig": row_sig,
                "static_secret": True,
                "value": dict(result),
            })
        return result
