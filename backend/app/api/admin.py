"""平台管理端接口：总览、平台模型配置与健康检测、用户与会话管理、用量聚合与审计日志。"""
from __future__ import annotations

import asyncio
import csv
import io
import time
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from .. import platform_models, platform_ops
from ..agent import model_catalog
from ..agent.model_capabilities import infer_vision
from ..agent.model_purposes import save_purpose_default
from ..agent.settings import AgentSettingsConflict
from ..auth import (
    QQ_ACCOUNT_SUFFIX,
    _OTP_ONLY_PASSWORD_PREFIX,
    _email_hash,
    clear_user_login_lock,
    create_admin_password_reset_token,
    create_invite_code,
    current_user,
    list_invite_codes,
    list_user_sessions,
    revoke_all_user_sessions,
    revoke_invite_code,
    revoke_user_session,
)
from ..branding import env
from ..database_lifecycle import database_status
from ..db import connect
from ..model_protocol import protocol_requires_api_key
from ..models import ModelProviderError, build_model_provider
from ..models.catalog_discovery import all_model_kinds, normalize_catalog, store_discovery
from ..observability.model_monitor import ERROR_LABELS
from ..secret_store import SecretStoreUnavailable
from ..version import APP_VERSION
from ..web_session import request_authorization
from ..workspace import auth_db_path
from .model_contracts import ConnectionCreateIn, ConnectionUpdateIn, DefaultProfileIn, ProfileCreateIn, ProfileUpdateIn


def require_admin(request: Request) -> dict[str, Any]:
    user = getattr(request.state, "user", None) or current_user(request_authorization(request))
    if user["role"] != "admin":
        raise HTTPException(status_code=403, detail="需要管理员权限")
    return user


router = APIRouter(prefix="/admin", dependencies=[Depends(require_admin)])

_AUDIT_SCHEMA = """
CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_user_id INTEGER NOT NULL,
    actor_email TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON admin_audit_logs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_action ON admin_audit_logs(action, id DESC);
"""


def _ensure_audit_table(path: Path) -> None:
    with connect(path) as conn:
        conn.executescript(_AUDIT_SCHEMA)


def _record_audit(
    actor: dict[str, Any],
    action: str,
    target_type: str,
    target_id: Any,
    summary: str,
) -> None:
    """记录管理员写操作审计日志；摘要禁止包含密钥、密码或令牌。"""
    path = platform_models.ensure_platform_db()
    _ensure_audit_table(path)
    with connect(path) as conn:
        conn.execute(
            """INSERT INTO admin_audit_logs (actor_user_id, actor_email, action, target_type, target_id, summary)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (int(actor["id"]), str(actor["email"]), action, target_type, str(target_id), summary[:300]),
        )


def _mutate(operation, *args) -> dict[str, Any]:
    path = platform_models.ensure_platform_db()
    try:
        operation(*args, db_path=path)
        return model_catalog.get_model_catalog(path)
    except AgentSettingsConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except SecretStoreUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/me")
def admin_me(user: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    return user


@router.get("/system")
def admin_system() -> dict[str, Any]:
    return {
        "version": APP_VERSION,
        "instance_id": env("TUANTUAN_INSTANCE_ID", "web"),
        "database": database_status(),
    }


@router.get("/overview")
def admin_overview() -> dict[str, Any]:
    now = int(time.time())
    with connect(auth_db_path()) as conn:
        user_stats = dict(
            conn.execute(
                """SELECT COUNT(*) AS total,
                          COALESCE(SUM(status = 'active'), 0) AS active,
                          COALESCE(SUM(status != 'active'), 0) AS disabled,
                          COALESCE(SUM(role = 'admin' AND status = 'active'), 0) AS admins,
                          COALESCE(SUM(created_at >= datetime('now', '-7 days')), 0) AS new_7d
                   FROM users"""
            ).fetchone()
        )
        active_sessions = int(
            conn.execute(
                "SELECT COUNT(*) FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ?",
                (now,),
            ).fetchone()[0]
        )
    catalog = model_catalog.get_model_catalog(platform_models.ensure_platform_db())
    usage_7d = platform_ops.query_usage_report(days=7)["summary"]
    health_24h = platform_ops.query_platform_health(hours=24)
    connections = {item["id"]: item for item in catalog["connections"]}
    profiles = {item["id"]: item for item in catalog["profiles"]}
    purpose_defaults = []
    for purpose, profile_id in catalog["purpose_defaults"].items():
        profile = profiles.get(profile_id) if profile_id else None
        connection = connections.get(profile["connection_id"]) if profile else None
        purpose_defaults.append({
            "purpose": purpose,
            "profile_id": profile_id,
            "model_name": profile["model_name"] if profile else None,
            "connection_name": connection["name"] if connection else None,
            "health": health_24h.get(profile_id, {"calls": 0, "errors": 0, "success_rate": None, "avg_latency_ms": None, "error_breakdown": []}) if profile_id else None,
        })
    return {
        "service": admin_system(),
        "users": {**user_stats, "active_sessions": active_sessions},
        "models": {
            "connections_total": len(catalog["connections"]),
            "connections_enabled": sum(1 for item in catalog["connections"] if item["enabled"]),
            "profiles_total": len(catalog["profiles"]),
            "profiles_published": sum(
                1 for item in catalog["profiles"]
                if item["enabled"] and connections.get(item["connection_id"], {}).get("enabled")
            ),
            "purpose_defaults": purpose_defaults,
        },
        "usage_7d": usage_7d,
    }


@router.get("/model/catalog")
def platform_catalog() -> dict[str, Any]:
    return model_catalog.get_model_catalog(platform_models.ensure_platform_db())


@router.get("/model/health")
def model_health(hours: int = 24) -> dict[str, dict[str, Any]]:
    return platform_ops.query_platform_health(hours=hours)


@router.post("/model/connections")
def create_connection(payload: ConnectionCreateIn, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    catalog = _mutate(model_catalog.create_model_connection, payload.model_dump(exclude_unset=True))
    _record_audit(actor, "connection.create", "connection", payload.name or payload.model_base_url, f"添加供应商 {payload.name or payload.model_base_url}")
    return catalog


@router.patch("/model/connections/{connection_id}")
async def update_connection(
    connection_id: str,
    payload: ConnectionUpdateIn,
    actor: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    catalog = await asyncio.to_thread(_mutate, model_catalog.update_model_connection, connection_id, payload.model_dump(exclude_unset=True))
    conn_name = next((item["name"] or item["model_base_url"] for item in catalog["connections"] if item["id"] == connection_id), connection_id)
    fields = sorted(payload.model_dump(exclude_unset=True).keys() - {"expected_revision"})
    label = "、".join("更新密钥" if item == "api_key" else item for item in fields)
    _record_audit(actor, "connection.update", "connection", connection_id, f"更新供应商「{conn_name}」（{label or '无字段变更'}）")
    # 保存新密钥后，补检测该供应商下还没有结论的模型。
    return await _detect_vision(connection_id=connection_id) if payload.api_key else catalog


@router.delete("/model/connections/{connection_id}")
def remove_connection(
    connection_id: str,
    expected_revision: int,
    actor: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    before = model_catalog.get_model_catalog(platform_models.ensure_platform_db())
    conn_name = next((item["name"] or item["model_base_url"] for item in before["connections"] if item["id"] == connection_id), connection_id)
    catalog = _mutate(model_catalog.remove_model_connection, connection_id, {"expected_revision": expected_revision})
    _record_audit(actor, "connection.delete", "connection", connection_id, f"删除供应商「{conn_name}」及关联模型")
    return catalog


class AdminProfileIn(ProfileCreateIn):
    output_types: list[Literal["chat", "image", "video"]] | None = None


class BatchProfileItemIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model_name: str = Field(min_length=1, max_length=120)
    output_types: list[Literal["chat", "image", "video"]] | None = None


class BatchProfilesIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    connection_id: str = Field(min_length=1, max_length=120)
    items: list[BatchProfileItemIn] = Field(min_length=1, max_length=100)


_OUTPUT_CAPABILITIES = {"chat": "chat", "image": "image_generation", "video": "video_generation"}


def _build_profile_values(
    connection_id: str,
    model_name: str,
    output_types: list[Literal["chat", "image", "video"]] | None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    values = {"connection_id": connection_id, "model_name": model_name, **(extra or {})}
    if output_types is not None:
        values["capabilities"] = {
            capability: "supported" if kind in output_types else "unsupported"
            for kind, capability in _OUTPUT_CAPABILITIES.items()
        }
    # 模型名能明确判断是否支持图片输入时直接采用，判断不了的对话模型再向上游实际检测。
    vision = infer_vision(model_name)["status"]
    if vision != "unknown":
        values["capabilities"] = {**values.get("capabilities", {}), "vision": vision}
    return {**values, "enabled": False}


async def _probe_vision(path, profile: dict[str, Any]) -> None:
    """向上游发一张小图，按实际响应记录该模型是否支持图片输入；失败时保持“未知”，不影响原操作。"""
    try:
        # 未发布的模型也要能检测，所以用供应商凭证加上该模型名，而不是按已启用的档案解析。
        connection = await asyncio.to_thread(model_catalog.get_service_connection, profile["connection_id"], path)
        provider = build_model_provider(
            model=profile["model_name"], base_url=connection["model_base_url"],
            api_key=connection["api_key"], protocol=connection["model_protocol"], timeout_seconds=10,
        )
        vision = await asyncio.wait_for(provider.probe_vision(), 15)
        if vision.get("status") in {"supported", "unsupported"}:
            await asyncio.to_thread(model_catalog.update_model_profile, profile["id"], {"capabilities": {"vision": vision["status"]}}, path)
    except (TimeoutError, ValueError, SecretStoreUnavailable, ModelProviderError):
        return


async def _detect_vision(*, connection_id: str | None = None, profile_id: str | None = None) -> dict[str, Any]:
    """检测范围内“模型名判断不了、尚未记录”的对话模型是否支持图片输入，返回最新目录。"""
    path = platform_models.ensure_platform_db()
    catalog = model_catalog.get_model_catalog(path)
    pending = [
        item for item in catalog["profiles"]
        if (item["id"] == profile_id or item["connection_id"] == connection_id)
        and "chat" in item["output_types"] and "vision" not in item["supported_purposes"]
        and item["capabilities"].get("vision", "unknown") == "unknown" and infer_vision(item["model_name"])["status"] == "unknown"
    ]
    if not pending:
        return catalog
    await asyncio.gather(*(_probe_vision(path, item) for item in pending))
    return model_catalog.get_model_catalog(path)


@router.post("/model/profiles")
async def create_profile(payload: AdminProfileIn, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    # 新增模型默认不发布，需管理员在模型列表中显式开启。
    extra = payload.model_dump(exclude_unset=True, exclude={"connection_id", "model_name", "output_types"})
    values = _build_profile_values(payload.connection_id, payload.model_name, payload.output_types, extra)
    catalog = await asyncio.to_thread(_mutate, model_catalog.add_model_profile, values)
    profile = next(item for item in catalog["profiles"] if item["connection_id"] == payload.connection_id and item["model_name"] == payload.model_name)
    _record_audit(actor, "profile.create", "profile", profile["id"], f"添加模型 {payload.model_name}")
    return await _detect_vision(profile_id=profile["id"])


@router.post("/model/profiles/batch")
async def batch_create_profiles(
    payload: BatchProfilesIn,
    actor: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """批量添加模型档案（默认未发布），跳过已存在模型并在末尾并发探测未确认的视觉能力。"""
    path = platform_models.ensure_platform_db()
    existing = {
        item["model_name"]
        for item in model_catalog.get_model_catalog(path)["profiles"]
        if item["connection_id"] == payload.connection_id
    }
    seen: set[str] = set()
    to_add: list[BatchProfileItemIn] = []
    for item in payload.items:
        name = item.model_name.strip()
        if not name or name in existing or name in seen:
            continue
        seen.add(name)
        to_add.append(BatchProfileItemIn(model_name=name, output_types=item.output_types))

    def _add_all() -> dict[str, Any]:
        for item in to_add:
            values = _build_profile_values(payload.connection_id, item.model_name, item.output_types)
            model_catalog.add_model_profile(values, db_path=path)
        return model_catalog.get_model_catalog(path)

    try:
        catalog = await asyncio.to_thread(_add_all)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if to_add:
        _record_audit(actor, "profile.batch_create", "connection", payload.connection_id, f"批量添加 {len(to_add)} 个模型")
        return await _detect_vision(connection_id=payload.connection_id)
    return catalog


@router.patch("/model/profiles/{profile_id}")
async def update_profile(
    profile_id: str,
    payload: ProfileUpdateIn,
    actor: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    catalog = await asyncio.to_thread(_mutate, model_catalog.update_model_profile, profile_id, payload.model_dump(exclude_unset=True))
    model_name = next((item["model_name"] for item in catalog["profiles"] if item["id"] == profile_id), profile_id)
    fields = sorted(payload.model_dump(exclude_unset=True).keys() - {"expected_revision"})
    _record_audit(actor, "profile.update", "profile", profile_id, f"更新模型「{model_name}」（{'、'.join(fields) or '无变更'}）")
    # 发布时补检测，管理员先加模型后填密钥的情况也能覆盖到。
    return await _detect_vision(profile_id=profile_id) if payload.enabled else catalog


@router.delete("/model/profiles/{profile_id}")
def remove_profile(
    profile_id: str,
    expected_revision: int,
    actor: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    before = model_catalog.get_model_catalog(platform_models.ensure_platform_db())
    model_name = next((item["model_name"] for item in before["profiles"] if item["id"] == profile_id), profile_id)
    catalog = _mutate(model_catalog.remove_model_profile, profile_id, {"expected_revision": expected_revision})
    _record_audit(actor, "profile.delete", "profile", profile_id, f"删除平台模型「{model_name}」")
    return catalog


@router.post("/model/profiles/{profile_id}/test")
async def test_profile(
    profile_id: str,
    actor: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """主动验证单个平台模型连通性；不返回上游原始响应体，防止泄露密钥或网关细节。"""
    path = platform_models.ensure_platform_db()
    catalog = await asyncio.to_thread(model_catalog.get_model_catalog, path)
    profile = next((item for item in catalog["profiles"] if item["id"] == profile_id), None)
    if profile is None:
        raise HTTPException(status_code=404, detail="模型档案不存在")
    try:
        connection = await asyncio.to_thread(model_catalog.get_service_connection, profile["connection_id"], path)
    except (ValueError, SecretStoreUnavailable) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if protocol_requires_api_key(connection.get("resolved_model_protocol", "openai")) and not connection.get("api_key"):
        _record_audit(actor, "profile.test", "profile", profile_id, f"测试模型 {profile['model_name']}：未配置密钥")
        return {"ok": False, "profile_id": profile_id, "model_name": profile["model_name"], "latency_ms": 0, "error_code": "not_configured", "message": "尚未配置 API Key"}
    provider = build_model_provider(
        model=profile["model_name"],
        base_url=connection["model_base_url"],
        api_key=connection["api_key"],
        protocol=connection["model_protocol"],
        timeout_seconds=15,
    )
    started = time.perf_counter()
    try:
        await asyncio.wait_for(provider.check_connection(), 15)
        latency_ms = round((time.perf_counter() - started) * 1000)
        result = {"ok": True, "profile_id": profile_id, "model_name": profile["model_name"], "latency_ms": latency_ms, "error_code": "", "message": "连接正常"}
    except TimeoutError:
        latency_ms = round((time.perf_counter() - started) * 1000)
        result = {"ok": False, "profile_id": profile_id, "model_name": profile["model_name"], "latency_ms": latency_ms, "error_code": "request_timeout", "message": "连接超时（15 秒）"}
    except ModelProviderError as exc:
        latency_ms = round((time.perf_counter() - started) * 1000)
        result = {"ok": False, "profile_id": profile_id, "model_name": profile["model_name"], "latency_ms": latency_ms, "error_code": exc.code, "message": ERROR_LABELS.get(exc.code, "上游服务返回异常")}
    except Exception:
        latency_ms = round((time.perf_counter() - started) * 1000)
        result = {"ok": False, "profile_id": profile_id, "model_name": profile["model_name"], "latency_ms": latency_ms, "error_code": "provider_error", "message": "连接测试失败，请检查供应商配置"}
    _record_audit(actor, "profile.test", "profile", profile_id, f"测试模型 {profile['model_name']}：{'成功' if result['ok'] else result['error_code']}")
    return result


class MediaPriceIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["image", "video"]
    unit_price_usd: float | None = Field(ge=0, allow_inf_nan=False)


@router.get("/model/media-prices")
def media_prices() -> list[dict[str, Any]]:
    return platform_ops.list_media_prices()


@router.put("/model/media-prices/{profile_id}")
def update_media_price(profile_id: str, payload: MediaPriceIn, actor: dict[str, Any] = Depends(require_admin)) -> list[dict[str, Any]]:
    """设置或清除一个平台模型的单价（图片按张，视频按秒），返回全部单价。"""
    profile = next((item for item in model_catalog.get_model_catalog(platform_models.ensure_platform_db())["profiles"] if item["id"] == profile_id), None)
    if profile is None:
        raise HTTPException(status_code=404, detail="模型不存在")
    platform_ops.save_media_price(profile_id, payload.kind, payload.unit_price_usd)
    _record_audit(actor, "media_price.update", "profile", profile_id,
                  f"设置模型「{profile['model_name']}」{'生图' if payload.kind == 'image' else '视频'}单价为 "
                  f"{'未定价' if payload.unit_price_usd is None else f'${payload.unit_price_usd}'}")
    return platform_ops.list_media_prices()


class PurposeDefaultIn(BaseModel):
    profile_id: str | None
    expected_version: int


@router.post("/model/defaults/{purpose}")
def set_purpose_default(
    purpose: str,
    payload: PurposeDefaultIn,
    actor: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    catalog = _mutate(save_purpose_default, purpose, payload.model_dump())
    model_name = next((item["model_name"] for item in catalog["profiles"] if item["id"] == payload.profile_id), payload.profile_id) if payload.profile_id else "未设置"
    _record_audit(actor, "purpose_default.set", "purpose", purpose, f"设置 {purpose} 默认模型为「{model_name}」")
    return catalog


@router.post("/model/default")
def set_default(payload: DefaultProfileIn, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    catalog = _mutate(model_catalog.set_default_model_profile, payload.profile_id)
    _record_audit(actor, "default_profile.set", "profile", payload.profile_id, f"设置平台默认模型为 {payload.profile_id}")
    return catalog


@router.post("/model/connections/{connection_id}/discover")
async def discover(connection_id: str) -> dict[str, Any]:
    """按连接 ID 获取并缓存平台模型目录，返回模型列表和声明，连接或上游异常转为 HTTP 错误。"""
    path = platform_models.ensure_platform_db()
    try:
        connection = await asyncio.to_thread(model_catalog.get_service_connection, connection_id, path)
        provider = build_model_provider(
            model=connection["model_name"], base_url=connection["model_base_url"],
            api_key=connection["api_key"], protocol=connection["model_protocol"], timeout_seconds=20,
        )
        started_at = datetime.now(timezone.utc)
        with all_model_kinds():
            models = await provider.list_models()
        entries = getattr(models, "entries", None) or normalize_catalog(models, api_key=connection["api_key"])

        def save_catalog():
            with model_catalog.connect(path) as conn:
                return store_discovery(conn, connection_id, connection["connection_revision"], entries,
                                       api_key=connection["api_key"], started_at=started_at)

        if not await asyncio.to_thread(save_catalog):
            raise HTTPException(status_code=409, detail="连接已更新，请重新获取模型列表")
        return {"models": list(models), "entries": entries}
    except (ValueError, SecretStoreUnavailable) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ModelProviderError as exc:
        hint = "；多数服务的 API 根路径需带 /v1，例如 https://example.com/v1" if exc.code == "route_not_found" else ""
        # 网关错误正文可能包含鉴权头或带凭证的地址，只返回本地生成的说明。
        raise HTTPException(status_code=502, detail=f"获取模型列表失败，请检查供应商地址、协议和密钥{hint}") from None


# 最近活跃取该用户仍保留的会话记录中的最近使用时间；过期会话被清理后无法追溯。
_USER_SELECT = """SELECT id, email, display_name, password_hash, role, status, created_at,
       (SELECT MAX(last_used_at) FROM auth_sessions WHERE auth_sessions.user_id = users.id) AS last_active_at
  FROM users"""
_USER_ORDER = {"created": "id DESC", "last_active": "COALESCE(last_active_at, 0) DESC, id DESC"}


def _locked_email_hashes(conn, now: int) -> set[str]:
    return {
        str(row["email_hash"])
        for row in conn.execute("SELECT email_hash FROM auth_login_attempts WHERE locked_until > ? AND email_hash != ''", (now,))
    }


def _user_items(conn, rows: list[dict[str, Any]], now: int) -> list[dict[str, Any]]:
    """为 users 行补齐活跃会话数、登录方式、登录锁定与最近活跃时间，不返回密码哈希。"""
    ids = [int(row["id"]) for row in rows]
    placeholders = ",".join("?" for _ in ids)
    sessions = {
        int(row["user_id"]): int(row["cnt"])
        for row in conn.execute(
            f"SELECT user_id, COUNT(*) AS cnt FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ? AND user_id IN ({placeholders}) GROUP BY user_id",
            [now, *ids],
        )
    }
    qq_map = {
        int(row["user_id"]): int(row["qq_only"])
        for row in conn.execute(f"SELECT user_id, qq_only FROM auth_qq_identities WHERE user_id IN ({placeholders})", ids)
    }
    otp_ids = {
        int(row["user_id"])
        for row in conn.execute(f"SELECT user_id FROM auth_email_otp_enrollments WHERE user_id IN ({placeholders})", ids)
    }
    locked_hashes = _locked_email_hashes(conn, now)
    items: list[dict[str, Any]] = []
    for row in rows:
        uid = int(row["id"])
        qq_only = qq_map.get(uid)
        methods: list[str] = []
        if not str(row["password_hash"]).startswith(_OTP_ONLY_PASSWORD_PREFIX) and not str(row["email"]).endswith(QQ_ACCOUNT_SUFFIX) and qq_only != 1:
            methods.append("password")
        if uid in otp_ids:
            methods.append("email_otp")
        if uid in qq_map:
            methods.append("qq")
        items.append({
            "id": uid,
            "email": row["email"],
            "display_name": row["display_name"],
            "role": row["role"],
            "status": row["status"],
            "created_at": row["created_at"],
            "last_active_at": int(row["last_active_at"] or 0) or None,
            "active_sessions": sessions.get(uid, 0),
            "login_methods": methods,
            "locked": _email_hash(row["email"]) in locked_hashes,
        })
    return items


@router.get("/users")
def list_users(
    q: str = "",
    role: Literal["", "admin", "user"] = "",
    status: Literal["", "active", "disabled"] = "",
    locked: bool = False,
    sort: Literal["created", "last_active"] = "created",
    page: int = 1,
    page_size: int = 20,
) -> dict[str, Any]:
    page = max(page, 1)
    page_size = min(max(page_size, 1), 100)
    conditions: list[str] = []
    params: list[Any] = []
    query = q.strip()
    if query:
        like = f"%{query}%"
        conditions.append("(email LIKE ? OR display_name LIKE ?)")
        params.extend([like, like])
    if role:
        conditions.append("role = ?")
        params.append(role)
    if status:
        conditions.append("status = ?")
        params.append(status)
    now = int(time.time())

    with connect(auth_db_path()) as conn:
        if locked:
            # 锁定记录只存邮箱哈希，无法在 SQL 内匹配，先在 Python 中换算出被锁定的用户 ID。
            hashes = _locked_email_hashes(conn, now)
            locked_ids = [str(int(row["id"])) for row in conn.execute("SELECT id, email FROM users") if _email_hash(row["email"]) in hashes]
            conditions.append(f"id IN ({','.join(locked_ids) or 'NULL'})")
        where = f"WHERE {' AND '.join(conditions)}" if conditions else ""
        total = int(conn.execute(f"SELECT COUNT(*) FROM users {where}", params).fetchone()[0])
        rows = [
            dict(row)
            for row in conn.execute(
                f"{_USER_SELECT} {where} ORDER BY {_USER_ORDER[sort]} LIMIT ? OFFSET ?",
                [*params, page_size, (page - 1) * page_size],
            )
        ]
        items = _user_items(conn, rows, now) if rows else []
    return {"items": items, "total": total, "page": page, "page_size": page_size}


@router.get("/users/{user_id}")
def user_detail(user_id: int, request: Request) -> dict[str, Any]:
    """返回单个用户的账号信息、活跃会话、今日配额占用、近 30 天按模型用量与工作区存储。"""
    now = int(time.time())
    with connect(auth_db_path()) as conn:
        rows = [dict(row) for row in conn.execute(f"{_USER_SELECT} WHERE id = ?", (user_id,))]
        if not rows:
            raise HTTPException(status_code=404, detail="用户不存在")
        item = _user_items(conn, rows, now)[0]
    token = (request_authorization(request) or "").partition(" ")[2].strip()
    return {
        **item,
        "sessions": list_user_sessions(user_id, token),
        "usage": platform_ops.query_user_usage(user_id),
        "storage": next((ws for ws in platform_ops.collect_storage_stats()["workspaces"] if ws["user_id"] == user_id), None),
    }


@router.delete("/users/{user_id}/sessions/{session_id}")
def revoke_single_session(
    user_id: int,
    session_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    with connect(auth_db_path()) as conn:
        target = conn.execute("SELECT email FROM users WHERE id = ?", (user_id,)).fetchone()
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")
    # 传入管理员自己的令牌，避免在后台误下线当前正在使用的会话。
    token = (request_authorization(request) or "").partition(" ")[2].strip()
    if not revoke_user_session(user_id, session_id, token):
        raise HTTPException(status_code=404, detail="会话不存在或已失效")
    _record_audit(actor, "user.revoke_session", "user", user_id, f"下线 {target['email']} 的会话 {session_id[:8]}")
    return {"ok": True}


class RoleIn(BaseModel):
    role: Literal["admin", "user"]


@router.patch("/users/{user_id}/role")
def set_role(user_id: int, payload: RoleIn, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    with connect(auth_db_path()) as conn:
        conn.execute("BEGIN IMMEDIATE")
        target = conn.execute("SELECT email, role, status FROM users WHERE id = ?", (user_id,)).fetchone()
        if target is None:
            raise HTTPException(status_code=404, detail="用户不存在")
        if (
            payload.role == "user"
            and target["role"] == "admin"
            and target["status"] == "active"
            and conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active' AND id != ?", (user_id,)).fetchone()[0] == 0
        ):
            raise HTTPException(status_code=409, detail="至少保留一名管理员")
        conn.execute("UPDATE users SET role = ? WHERE id = ?", (payload.role, user_id))
    _record_audit(actor, "user.role", "user", user_id, f"将 {target['email']} 角色设为 {payload.role}")
    return {"id": user_id, "role": payload.role}


class StatusIn(BaseModel):
    status: Literal["active", "disabled"]


@router.patch("/users/{user_id}/status")
def set_user_status(user_id: int, payload: StatusIn, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    with connect(auth_db_path()) as conn:
        conn.execute("BEGIN IMMEDIATE")
        target = conn.execute("SELECT email, role FROM users WHERE id = ?", (user_id,)).fetchone()
        if target is None:
            raise HTTPException(status_code=404, detail="用户不存在")
        if (
            payload.status == "disabled"
            and target["role"] == "admin"
            and conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active' AND id != ?", (user_id,)).fetchone()[0] == 0
        ):
            raise HTTPException(status_code=409, detail="至少保留一名活跃管理员")
        conn.execute("UPDATE users SET status = ? WHERE id = ?", (payload.status, user_id))
    revoked = revoke_all_user_sessions(user_id) if payload.status == "disabled" else 0
    _record_audit(actor, "user.status", "user", user_id, f"将 {target['email']} 状态设为 {payload.status}")
    return {"id": user_id, "status": payload.status, "revoked_sessions": revoked}


@router.post("/users/{user_id}/revoke-sessions")
def revoke_user_sessions(user_id: int, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    with connect(auth_db_path()) as conn:
        target = conn.execute("SELECT email FROM users WHERE id = ?", (user_id,)).fetchone()
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")
    revoked = revoke_all_user_sessions(user_id)
    _record_audit(actor, "user.revoke_sessions", "user", user_id, f"撤销 {target['email']} 的 {revoked} 个活跃会话")
    return {"id": user_id, "revoked": revoked}


@router.post("/users/{user_id}/unlock")
def unlock_user_login(user_id: int, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    with connect(auth_db_path()) as conn:
        target = conn.execute("SELECT email FROM users WHERE id = ?", (user_id,)).fetchone()
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")
    cleared = clear_user_login_lock(str(target["email"]))
    _record_audit(actor, "user.unlock", "user", user_id, f"解除 {target['email']} 的登录锁定")
    return {"id": user_id, "cleared": cleared}


@router.post("/users/{user_id}/password-reset-token")
def issue_user_password_reset_token(user_id: int, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    with connect(auth_db_path()) as conn:
        target = conn.execute("SELECT email FROM users WHERE id = ?", (user_id,)).fetchone()
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")
    issued = create_admin_password_reset_token(user_id, int(actor["id"]))
    _record_audit(actor, "user.password_reset_token", "user", user_id, f"为 {target['email']} 生成一次性重置密码口令")
    return {"id": user_id, **issued}


class InviteCodeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    note: str = Field(default="", max_length=120)
    max_uses: int = Field(default=1, ge=1, le=1000)
    expires_in_hours: int | None = Field(default=None, ge=1, le=8760)


@router.get("/invite-codes")
def get_invite_codes() -> dict[str, Any]:
    return {"items": list_invite_codes()}


@router.post("/invite-codes")
def post_invite_code(payload: InviteCodeIn, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    item = create_invite_code(
        note=payload.note,
        max_uses=payload.max_uses,
        expires_in_hours=payload.expires_in_hours,
        actor_id=int(actor["id"]),
    )
    _record_audit(actor, "invite.create", "invite", item["code_preview"], f"创建邀请码 {item['code_preview']}（可用 {item['max_uses']} 次）")
    return item


@router.post("/invite-codes/{code_hash}/revoke")
def post_revoke_invite_code(code_hash: str, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    if not revoke_invite_code(code_hash):
        raise HTTPException(status_code=404, detail="邀请码不存在或已作废")
    _record_audit(actor, "invite.revoke", "invite", code_hash[:12], f"作废邀请码 {code_hash[:12]}")
    return {"ok": True}


def _audit_filter(action: str, q: str, start: str, end: str) -> tuple[str, list[Any]]:
    conditions: list[str] = []
    params: list[Any] = []
    if action.strip():
        conditions.append("action = ?")
        params.append(action.strip())
    if q.strip():
        like = f"%{q.strip()}%"
        conditions.append("(actor_email LIKE ? OR target_id LIKE ? OR summary LIKE ?)")
        params.extend([like, like, like])
    for bound, op in ((start.strip(), ">="), (end.strip(), "<")):
        if not bound:
            continue
        try:
            parsed = date.fromisoformat(bound)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="日期格式无效，应为 YYYY-MM-DD") from exc
        rhs = "?" if op == ">=" else "date(?, '+1 day')"
        conditions.append(f"created_at {op} {rhs}")
        params.append(parsed.isoformat())
    return (f"WHERE {' AND '.join(conditions)}" if conditions else ""), params


@router.get("/audit-logs")
def audit_logs(
    action: str = "",
    q: str = "",
    start: str = "",
    end: str = "",
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    limit = min(max(limit, 1), 100)
    offset = max(offset, 0)
    path = platform_models.ensure_platform_db()
    _ensure_audit_table(path)
    where, params = _audit_filter(action, q, start, end)
    with connect(path) as conn:
        total = int(conn.execute(f"SELECT COUNT(*) FROM admin_audit_logs {where}", params).fetchone()[0])
        items = [
            dict(row)
            for row in conn.execute(
                f"SELECT id, actor_user_id, actor_email, action, target_type, target_id, summary, created_at FROM admin_audit_logs {where} ORDER BY id DESC LIMIT ? OFFSET ?",
                [*params, limit, offset],
            )
        ]
    return {"items": items, "total": total, "limit": limit, "offset": offset}


@router.get("/audit-logs/export")
def export_audit_logs(action: str = "", q: str = "", start: str = "", end: str = "") -> Response:
    path = platform_models.ensure_platform_db()
    _ensure_audit_table(path)
    where, params = _audit_filter(action, q, start, end)
    with connect(path) as conn:
        rows = conn.execute(
            f"SELECT id, created_at, actor_email, action, target_type, target_id, summary FROM admin_audit_logs {where} ORDER BY id DESC LIMIT 5000",
            params,
        ).fetchall()
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["ID", "时间", "操作人", "动作", "目标类型", "目标ID", "详情摘要"])
    for row in rows:
        writer.writerow([
            row["id"],
            row["created_at"],
            platform_ops.csv_safe_cell(row["actor_email"]),
            platform_ops.csv_safe_cell(row["action"]),
            platform_ops.csv_safe_cell(row["target_type"]),
            platform_ops.csv_safe_cell(row["target_id"]),
            platform_ops.csv_safe_cell(row["summary"]),
        ])
    return Response(
        content="\ufeff" + buf.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="tuantuan-audit-logs.csv"'},
    )


class PlatformPolicyIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    registration_open: bool | None = None
    registration_invite_only: bool | None = None
    allow_platform_models_for_users: bool | None = None
    global_daily_call_limit: int | None = None
    global_daily_token_limit: int | None = None
    global_daily_cost_limit_usd: float | None = None
    user_daily_call_limit: int | None = None
    user_daily_token_limit: int | None = None
    global_daily_image_limit: int | None = None
    global_daily_video_limit: int | None = None
    user_daily_image_limit: int | None = None
    user_daily_video_limit: int | None = None
    announcement_enabled: bool | None = None
    announcement_title: str | None = None
    announcement_body: str | None = None
    announcement_level: Literal["info", "warning", "danger"] | None = None
    alert_enabled: bool | None = None
    alert_error_rate_threshold: float | None = None
    alert_min_calls: int | None = None
    alert_window_minutes: int | None = None
    alert_cooldown_minutes: int | None = None
    alert_channel: Literal["webhook", "qq_group"] | None = None
    alert_webhook_url: str | None = None
    clear_alert_webhook_url: bool | None = None
    alert_qq_app_id: str | None = None
    alert_qq_group_openid: str | None = None
    alert_qq_app_secret: str | None = None
    clear_alert_qq_app_secret: bool | None = None


@router.get("/policy")
def get_policy() -> dict[str, Any]:
    return platform_ops.get_platform_policy()


@router.put("/policy")
def update_policy(payload: PlatformPolicyIn, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    raw = payload.model_dump(exclude_unset=True)
    try:
        saved = platform_ops.save_platform_policy(raw)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    fields = sorted("更新告警密钥" if item == "alert_qq_app_secret" else "更新告警地址" if item == "alert_webhook_url" else item for item in raw)
    _record_audit(actor, "platform.policy.update", "platform", "policy", f"更新平台策略（{'、'.join(fields) or '无变更'}）")
    return saved


@router.get("/alerts/history")
def alert_history(limit: int = 30) -> list[dict[str, Any]]:
    return platform_ops.list_alert_history(limit)


@router.post("/alerts/test")
async def test_alert(actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    event = await asyncio.to_thread(platform_ops.send_test_alert)
    _record_audit(actor, "alert.test", "alert", event["channel"], f"发送测试告警：{event['status']}")
    return event


@router.get("/storage")
def storage_stats(refresh: bool = False) -> dict[str, Any]:
    return platform_ops.collect_storage_stats(force=refresh)


class StorageCleanupIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prune_model_events: bool = True
    older_than_days: int = Field(default=30, ge=7, le=365)
    prune_expired_sessions: bool = True
    vacuum_dbs: bool = False


@router.post("/storage/cleanup")
def storage_cleanup(payload: StorageCleanupIn, actor: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    result = platform_ops.run_storage_cleanup(
        prune_model_events=payload.prune_model_events,
        older_than_days=payload.older_than_days,
        prune_expired_sessions=payload.prune_expired_sessions,
        vacuum_dbs=payload.vacuum_dbs,
    )
    _record_audit(
        actor,
        "storage.cleanup",
        "storage",
        "workspaces",
        f"清理事件 {result['deleted_model_events']} 条、认证记录 {result['deleted_auth_records']} 条，释放 {result['freed_bytes']} B",
    )
    return result


@router.get("/usage/report")
def usage_report(days: int = 30, start: str = "", end: str = "") -> dict[str, Any]:
    try:
        return platform_ops.query_usage_report(days=days, start=start, end=end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/usage/export")
def usage_export(days: int = 30, start: str = "", end: str = "") -> Response:
    try:
        content = platform_ops.export_usage_csv(days=days, start=start, end=end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return Response(
        content=content,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="tuantuan-usage.csv"'},
    )


@router.get("/usage")
def usage(days: int = 30) -> list[dict[str, Any]]:
    """按用户与平台模型聚合近 days 天的调用量（基于平台日汇总表）。"""
    return platform_ops.query_usage_report(days=days)["rows"]
