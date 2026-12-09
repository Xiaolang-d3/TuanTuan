"""平台管理端接口：配置供所有用户使用的模型、管理用户角色并查看用量。"""
from __future__ import annotations

import asyncio
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from .. import platform_models
from ..agent import model_catalog
from ..agent.model_capabilities import infer_vision
from ..agent.model_purposes import save_purpose_default
from ..agent.settings import AgentSettingsConflict
from ..auth import current_user
from ..db import connect
from ..models import ModelProviderError, build_model_provider
from ..models.catalog_discovery import all_model_kinds, normalize_catalog
from ..secret_store import SecretStoreUnavailable
from ..web_session import request_authorization
from ..workspace import auth_db_path, workspace_db_path, workspace_root_for
from .model_contracts import ConnectionCreateIn, ConnectionUpdateIn, DefaultProfileIn, ProfileCreateIn, ProfileUpdateIn


def require_admin(request: Request) -> dict[str, Any]:
    user = getattr(request.state, "user", None) or current_user(request_authorization(request))
    if user["role"] != "admin":
        raise HTTPException(status_code=403, detail="需要管理员权限")
    return user


router = APIRouter(prefix="/admin", dependencies=[Depends(require_admin)])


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


@router.get("/model/catalog")
def platform_catalog() -> dict[str, Any]:
    return model_catalog.get_model_catalog(platform_models.ensure_platform_db())


@router.post("/model/connections")
def create_connection(payload: ConnectionCreateIn) -> dict[str, Any]:
    return _mutate(model_catalog.create_model_connection, payload.model_dump(exclude_unset=True))


@router.patch("/model/connections/{connection_id}")
async def update_connection(connection_id: str, payload: ConnectionUpdateIn) -> dict[str, Any]:
    catalog = await asyncio.to_thread(_mutate, model_catalog.update_model_connection, connection_id, payload.model_dump(exclude_unset=True))
    # 保存新密钥后，补检测该供应商下还没有结论的模型。
    return await _detect_vision(connection_id=connection_id) if payload.api_key else catalog


@router.delete("/model/connections/{connection_id}")
def remove_connection(connection_id: str, expected_revision: int) -> dict[str, Any]:
    return _mutate(model_catalog.remove_model_connection, connection_id, {"expected_revision": expected_revision})


class AdminProfileIn(ProfileCreateIn):
    output_types: list[Literal["chat", "image", "video"]] | None = None


_OUTPUT_CAPABILITIES = {"chat": "chat", "image": "image_generation", "video": "video_generation"}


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
async def create_profile(payload: AdminProfileIn) -> dict[str, Any]:
    # 新增模型默认不发布，需管理员在模型列表中显式开启。
    values = payload.model_dump(exclude_unset=True, exclude={"output_types"})
    if payload.output_types is not None:
        values["capabilities"] = {capability: "supported" if kind in payload.output_types else "unsupported" for kind, capability in _OUTPUT_CAPABILITIES.items()}
    # 模型名能明确判断是否支持图片输入时直接采用，判断不了的对话模型再向上游实际检测。
    vision = infer_vision(payload.model_name)["status"]
    if vision != "unknown":
        values["capabilities"] = {**values.get("capabilities", {}), "vision": vision}
    catalog = await asyncio.to_thread(_mutate, model_catalog.add_model_profile, {**values, "enabled": False})
    profile = next(item for item in catalog["profiles"] if item["connection_id"] == payload.connection_id and item["model_name"] == payload.model_name)
    return await _detect_vision(profile_id=profile["id"])


@router.patch("/model/profiles/{profile_id}")
async def update_profile(profile_id: str, payload: ProfileUpdateIn) -> dict[str, Any]:
    catalog = await asyncio.to_thread(_mutate, model_catalog.update_model_profile, profile_id, payload.model_dump(exclude_unset=True))
    # 发布时补检测，管理员先加模型后填密钥的情况也能覆盖到。
    return await _detect_vision(profile_id=profile_id) if payload.enabled else catalog


class PurposeDefaultIn(BaseModel):
    profile_id: str | None
    expected_version: int


@router.post("/model/defaults/{purpose}")
def set_purpose_default(purpose: str, payload: PurposeDefaultIn) -> dict[str, Any]:
    return _mutate(save_purpose_default, purpose, payload.model_dump())


@router.post("/model/default")
def set_default(payload: DefaultProfileIn) -> dict[str, Any]:
    return _mutate(model_catalog.set_default_model_profile, payload.profile_id)


@router.post("/model/connections/{connection_id}/discover")
async def discover(connection_id: str) -> dict[str, Any]:
    """用平台保存的凭证读取上游模型列表，供管理员挑选要发布的模型。"""
    path = platform_models.ensure_platform_db()
    try:
        connection = await asyncio.to_thread(model_catalog.get_service_connection, connection_id, path)
        provider = build_model_provider(
            model=connection["model_name"], base_url=connection["model_base_url"],
            api_key=connection["api_key"], protocol=connection["model_protocol"], timeout_seconds=20,
        )
        with all_model_kinds():
            models = await provider.list_models()
        # 上游声明了模型类型就用上游的，否则按模型名推断，管理员可在模型列表里修正。
        return {"models": list(models), "entries": getattr(models, "entries", None) or normalize_catalog(models)}
    except (ValueError, SecretStoreUnavailable) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ModelProviderError as exc:
        hint = "；多数服务的 API 根路径需带 /v1，例如 https://example.com/v1" if exc.code == "route_not_found" else ""
        # 网关错误正文可能包含鉴权头或带凭证的地址，只返回本地生成的说明。
        raise HTTPException(status_code=502, detail=f"获取模型列表失败，请检查供应商地址、协议和密钥{hint}") from None


@router.get("/users")
def list_users() -> list[dict[str, Any]]:
    with connect(auth_db_path()) as conn:
        return [dict(row) for row in conn.execute("SELECT id, email, display_name, role, created_at FROM users ORDER BY id")]


class RoleIn(BaseModel):
    role: Literal["admin", "user"]


@router.patch("/users/{user_id}/role")
def set_role(user_id: int, payload: RoleIn) -> dict[str, Any]:
    with connect(auth_db_path()) as conn:
        conn.execute("BEGIN IMMEDIATE")
        if payload.role == "user" and conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin' AND id != ?", (user_id,)).fetchone()[0] == 0:
            raise HTTPException(status_code=409, detail="至少保留一名管理员")
        if not conn.execute("UPDATE users SET role = ? WHERE id = ?", (payload.role, user_id)).rowcount:
            raise HTTPException(status_code=404, detail="用户不存在")
    return {"id": user_id, "role": payload.role}


@router.get("/usage")
def usage(days: int = 30) -> list[dict[str, Any]]:
    """按用户与平台模型聚合近 days 天的调用量；调用事件保存在各用户工作区。"""
    with connect(auth_db_path()) as conn:
        users = [dict(row) for row in conn.execute("SELECT id, email FROM users ORDER BY id")]
    rows: list[dict[str, Any]] = []
    for user in users:
        path = workspace_db_path(workspace_root_for(user["id"]))
        if not path.exists():
            continue
        with connect(path) as conn:
            rows.extend(
                {"user_id": user["id"], "email": user["email"], **dict(row)}
                for row in conn.execute(
                    """SELECT profile_id, model_name, COUNT(*) AS calls,
                              SUM(status != 'success') AS errors,
                              SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
                              SUM(cost_usd) AS cost_usd
                       FROM model_service_events
                       WHERE profile_id LIKE 'platform:%' AND created_at >= datetime('now', ?)
                       GROUP BY profile_id, model_name""",
                    (f"-{max(days, 1)} days",),
                )
            )
    return rows
