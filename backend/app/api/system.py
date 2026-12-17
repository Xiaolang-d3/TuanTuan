from __future__ import annotations

from ..branding import env

import logging
import os
import sqlite3
from pathlib import Path
from typing import Any
from fastapi import APIRouter, Depends, HTTPException, Request
from .admin import require_admin
from ..workspace import ensure_workspace, list_user_ids, use_workspace
from ..database_lifecycle import database_status, initialize_or_report, rebuild_database_v2
from ..platform_ops import get_public_announcement
from ..agent.run_store import AgentRunStore
from ..version import APP_VERSION


router = APIRouter()


def _startup_workspace(user_id: int, root: Path) -> None:
    with use_workspace(user_id, root):
        AgentRunStore().interrupt_active_runs()


def startup() -> None:
    """启动阶段初始化或报告数据库状态，并对健康工作区执行运行中断恢复。"""
    initialize_or_report()
    user_ids = list_user_ids()
    if not user_ids:
        # A fresh installation only has the auth database. Business tables are
        # created with the first user's workspace, so there is nothing to recover.
        return
    logger = logging.getLogger(__name__)
    for user_id in user_ids:
        try:
            root = ensure_workspace(user_id)
            _startup_workspace(user_id, root)
        except (sqlite3.DatabaseError, ValueError) as exc:
            logger.warning("工作区 %s 启动恢复失败，已跳过等待恢复: %s", user_id, exc)


@router.get("/health")
def health() -> dict[str, str]:
    return {
        "status": "ok",
        "service": "tuantuan",
        "version": APP_VERSION,
        "instance_id": env("TUANTUAN_INSTANCE_ID", "web"),
    }


@router.get("/system/announcement")
def public_announcement() -> dict[str, Any]:
    return get_public_announcement()


@router.get("/system/database-status")
def get_database_status(request: Request) -> dict[str, Any]:
    """返回数据库就绪状态；仅向管理员返回服务端数据库绝对路径。"""
    status = database_status()
    user = getattr(request.state, "user", None)
    if not user or user.get("role") != "admin":
        status.pop("database_path", None)
    return status


@router.post("/system/database-rebuild")
def rebuild_database(payload: dict[str, Any], _: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    try:
        return rebuild_database_v2(str(payload.get("confirmation") or ""))
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
