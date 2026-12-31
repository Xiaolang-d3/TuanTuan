"""平台运维核心能力：长期用量日汇总、小时健康统计、配额与策略控制、异常错误率告警、磁盘统计与安全清理。"""
from __future__ import annotations

import csv
import io
import ipaddress
import json
import os
import socket
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator, Literal

from openai import APIError

from . import platform_models, secret_store
from .db import connect
from .models import ModelProviderError
from .models.image_errors import ImageRequestError, image_request_error
from .models.video_providers import VideoRequestError
from .workspace import auth_db_path, current_user_id, data_dir, workspace_db_path, workspace_root_for, workspaces_dir

_BIZ_TZ = timezone(timedelta(hours=8))

_OPS_SCHEMA = """
CREATE TABLE IF NOT EXISTS platform_usage_daily (
    day TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    profile_id TEXT NOT NULL,
    model_name TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    latency_ms_sum INTEGER NOT NULL DEFAULT 0,
    success_calls INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, user_id, profile_id, model_name)
);
CREATE INDEX IF NOT EXISTS idx_platform_usage_daily_day ON platform_usage_daily(day);
CREATE INDEX IF NOT EXISTS idx_platform_usage_daily_user_day ON platform_usage_daily(user_id, day);

CREATE TABLE IF NOT EXISTS platform_health_hourly (
    hour TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    error_code TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    latency_ms_sum INTEGER NOT NULL DEFAULT 0,
    success_calls INTEGER NOT NULL DEFAULT 0,
    last_error_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (hour, profile_id, error_code)
);
CREATE INDEX IF NOT EXISTS idx_platform_health_hourly_hour ON platform_health_hourly(hour);

CREATE TABLE IF NOT EXISTS platform_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS platform_alert_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL,
    status TEXT NOT NULL,
    error_rate REAL NOT NULL DEFAULT 0.0,
    calls INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_platform_alert_events_created ON platform_alert_events(created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS platform_media_prices (
    profile_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    unit_price_usd REAL NOT NULL,
    PRIMARY KEY (profile_id, kind)
);

CREATE TABLE IF NOT EXISTS platform_media_charges (
    operation_id TEXT PRIMARY KEY,
    day TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    profile_id TEXT NOT NULL,
    model_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    cost_usd REAL
);
CREATE INDEX IF NOT EXISTS idx_platform_media_charges_day ON platform_media_charges(day, user_id);

CREATE VIEW IF NOT EXISTS platform_usage_all AS
SELECT day, user_id, profile_id, model_name, calls, errors, input_tokens, output_tokens,
       cost_usd, latency_ms_sum, success_calls FROM platform_usage_daily
UNION ALL
SELECT day, user_id, profile_id, model_name, 0, 0, 0, 0, cost_usd, 0, 0 FROM platform_media_charges;
"""

DEFAULT_POLICY: dict[str, Any] = {
    "registration_open": True,
    "registration_invite_only": False,
    "allow_platform_models_for_users": True,
    "global_daily_call_limit": None,
    "global_daily_token_limit": None,
    "global_daily_cost_limit_usd": None,
    "user_daily_call_limit": None,
    "user_daily_token_limit": None,
    "global_daily_image_limit": None,
    "global_daily_video_limit": None,
    "user_daily_image_limit": None,
    "user_daily_video_limit": None,
    "announcement_enabled": False,
    "announcement_title": "",
    "announcement_body": "",
    "announcement_level": "info",
    "alert_enabled": False,
    "alert_error_rate_threshold": 20.0,
    "alert_min_calls": 10,
    "alert_window_minutes": 15,
    "alert_cooldown_minutes": 30,
    "alert_channel": "webhook",
    "alert_qq_app_id": "",
    "alert_qq_group_openid": "",
}

_ANNOUNCEMENT_LEVELS = frozenset({"info", "warning", "danger"})
_ALERT_CHANNELS = frozenset({"webhook", "qq_group"})
_QQ_API = "https://api.sgroup.qq.com"
_STORAGE_CACHE_TTL_SECONDS = 30.0
_HEALTH_PRUNE_INTERVAL_SECONDS = 300.0

_cache_lock = threading.RLock()
_policy_cache: dict[str, tuple[tuple[int, int, int, int] | None, dict[str, Any]]] = {}
_schema_cache: dict[str, tuple[int, int]] = {}
_storage_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_alert_lock = threading.Lock()
_event_window: dict[str, deque[tuple[float, bool]]] = {}
_last_alert_monotonic: dict[str, float] = {}
_last_health_prune: dict[str, float] = {}


class PlatformQuotaExceeded(ModelProviderError):
    """平台共享模型被限制访问或超过配额上限。"""


def _file_identity(path: Path) -> tuple[int, int] | None:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_dev, st.st_ino)


def _file_stamp(path: Path) -> tuple[int, int, int, int] | None:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_size)


def _ensure_ops_schema(path: Path) -> None:
    key = str(path.resolve())
    ident = _file_identity(path)
    with _cache_lock:
        if ident is not None and _schema_cache.get(key) == ident:
            return
    with connect(path) as conn:
        conn.executescript(_OPS_SCHEMA)
    new_ident = _file_identity(path)
    if new_ident is not None:
        with _cache_lock:
            _schema_cache[key] = new_ident


def invalidate_policy_cache() -> None:
    with _cache_lock:
        _policy_cache.clear()


def csv_safe_cell(value: Any) -> Any:
    """防止表格软件将导出的文本单元格解析为可执行公式。"""
    if isinstance(value, str) and value and value[0] in ("=", "+", "-", "@", "\t", "\r"):
        return f"'{value}"
    return value


def _is_disallowed_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    )


def _validate_webhook_url(url: str, *, resolve_dns: bool = False) -> str:
    cleaned = url.strip()
    parsed = urllib.parse.urlparse(cleaned)
    host = (parsed.hostname or "").strip().lower()
    if parsed.scheme not in {"http", "https"} or not host:
        raise ValueError("Webhook 地址必须为有效的 http:// 或 https:// 地址")
    if host in {"localhost", "localhost.localdomain"} or host.endswith(".local"):
        raise ValueError("Webhook 地址不能指向内网或本机地址")
    try:
        ip_literal = ipaddress.ip_address(host)
    except ValueError:
        ip_literal = None
    if ip_literal is not None:
        if _is_disallowed_ip(ip_literal):
            raise ValueError("Webhook 地址不能指向内网或本机地址")
        return cleaned
    if resolve_dns:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except socket.gaierror as exc:
            raise ValueError("Webhook 域名无法解析") from exc
        for _, _, _, _, sockaddr in infos:
            ip_obj = ipaddress.ip_address(sockaddr[0])
            if _is_disallowed_ip(ip_obj):
                raise ValueError("Webhook 地址不能指向内网或本机地址")
    return cleaned


def _mask_webhook_url(url: str) -> str:
    if not url:
        return ""
    parsed = urllib.parse.urlparse(url)
    segments = [seg for seg in parsed.path.split("/") if seg]
    masked_path = f"/{'/'.join(segments[:-1])}/***" if segments else ""
    return f"{parsed.scheme}://{parsed.netloc}{masked_path}"


def _opt_pos_int(value: Any, name: str) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"{name} 需要为正整数或留空")
    return value


def _opt_pos_float(value: Any, name: str) -> float | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        raise ValueError(f"{name} 需要为大于 0 的数字或留空")
    return round(float(value), 6)


def _bounded_int(value: Any, label: str, low: int, high: int, default: int) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise ValueError(f"{label} 需要为 {low} 到 {high} 之间的整数")
    return value


def _bounded_float(value: Any, label: str, low: float, high: float, default: float) -> float:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= float(value) <= high:
        raise ValueError(f"{label} 需要为 {low} 到 {high} 之间的数值")
    return float(value)


def _normalize_policy(
    raw: dict[str, Any],
    *,
    qq_secret_configured: bool = False,
    webhook_url: str = "",
) -> dict[str, Any]:
    merged = {**DEFAULT_POLICY, **raw}
    level = str(merged.get("announcement_level") or "info")
    channel = str(merged.get("alert_channel") or "webhook")
    return {
        "registration_open": bool(merged["registration_open"]),
        "registration_invite_only": bool(merged.get("registration_invite_only", False)),
        "allow_platform_models_for_users": bool(merged["allow_platform_models_for_users"]),
        "global_daily_call_limit": _opt_pos_int(merged.get("global_daily_call_limit"), "global_daily_call_limit"),
        "global_daily_token_limit": _opt_pos_int(merged.get("global_daily_token_limit"), "global_daily_token_limit"),
        "global_daily_cost_limit_usd": _opt_pos_float(merged.get("global_daily_cost_limit_usd"), "global_daily_cost_limit_usd"),
        "user_daily_call_limit": _opt_pos_int(merged.get("user_daily_call_limit"), "user_daily_call_limit"),
        "user_daily_token_limit": _opt_pos_int(merged.get("user_daily_token_limit"), "user_daily_token_limit"),
        "global_daily_image_limit": _opt_pos_int(merged.get("global_daily_image_limit"), "global_daily_image_limit"),
        "global_daily_video_limit": _opt_pos_int(merged.get("global_daily_video_limit"), "global_daily_video_limit"),
        "user_daily_image_limit": _opt_pos_int(merged.get("user_daily_image_limit"), "user_daily_image_limit"),
        "user_daily_video_limit": _opt_pos_int(merged.get("user_daily_video_limit"), "user_daily_video_limit"),
        "announcement_enabled": bool(merged["announcement_enabled"]),
        "announcement_title": str(merged.get("announcement_title") or "").strip()[:120],
        "announcement_body": str(merged.get("announcement_body") or "").strip()[:1000],
        "announcement_level": level if level in _ANNOUNCEMENT_LEVELS else "info",
        "alert_enabled": bool(merged["alert_enabled"]),
        "alert_error_rate_threshold": _bounded_float(merged.get("alert_error_rate_threshold"), "错误率阈值", 1.0, 100.0, 20.0),
        "alert_min_calls": _bounded_int(merged.get("alert_min_calls"), "最小采样次数", 1, 10000, 10),
        "alert_window_minutes": _bounded_int(merged.get("alert_window_minutes"), "统计窗口(分钟)", 1, 1440, 15),
        "alert_cooldown_minutes": _bounded_int(merged.get("alert_cooldown_minutes"), "告警冷却(分钟)", 1, 1440, 30),
        "alert_channel": channel if channel in _ALERT_CHANNELS else "webhook",
        "alert_webhook_configured": bool(webhook_url),
        "alert_webhook_url_preview": _mask_webhook_url(webhook_url),
        "alert_qq_app_id": str(merged.get("alert_qq_app_id") or "").strip()[:120],
        "alert_qq_group_openid": str(merged.get("alert_qq_group_openid") or "").strip()[:120],
        "alert_qq_secret_configured": qq_secret_configured,
    }


def get_platform_policy() -> dict[str, Any]:
    """只读返回平台策略（脱敏展示密钥与 Webhook Token）；平台库不存在时不触发写盘。"""
    path = platform_models.platform_db_path()
    key = str(path.resolve())
    stamp = _file_stamp(path)
    if stamp is None:
        return {
            **DEFAULT_POLICY,
            "alert_webhook_configured": False,
            "alert_webhook_url_preview": "",
            "alert_qq_secret_configured": False,
        }
    with _cache_lock:
        cached = _policy_cache.get(key)
        if cached is not None and cached[0] == stamp:
            return dict(cached[1])
    raw: dict[str, Any] = {}
    secret_configured = False
    webhook_url = ""
    try:
        with connect(path) as conn:
            settings_map = {
                str(row["key"]): row["value_json"]
                for row in conn.execute(
                    "SELECT key, value_json FROM platform_settings WHERE key IN ('policy', 'alert_qq_secret_ref', 'alert_qq_app_secret', 'alert_webhook_url_raw')"
                )
            }
        if "policy" in settings_map:
            raw = json.loads(settings_map["policy"] or "{}")
        if "alert_webhook_url_raw" in settings_map:
            webhook_url = str(json.loads(settings_map["alert_webhook_url_raw"] or '""'))
        elif raw.get("alert_webhook_url"):
            webhook_url = str(raw.get("alert_webhook_url") or "")
        secret_configured = bool(
            (settings_map.get("alert_qq_secret_ref") and json.loads(settings_map["alert_qq_secret_ref"] or '""'))
            or (settings_map.get("alert_qq_app_secret") and json.loads(settings_map["alert_qq_app_secret"] or '""'))
        )
    except sqlite3.DatabaseError:
        pass
    normalized = _normalize_policy(raw, qq_secret_configured=secret_configured, webhook_url=webhook_url)
    with _cache_lock:
        _policy_cache[key] = (stamp, normalized)
    return dict(normalized)


def _get_alert_webhook_url() -> str:
    path = platform_models.platform_db_path()
    if not path.exists():
        return ""
    try:
        with connect(path) as conn:
            row = conn.execute("SELECT value_json FROM platform_settings WHERE key = 'alert_webhook_url_raw'").fetchone()
            if row is not None:
                return str(json.loads(row[0] or '""'))
            pol = conn.execute("SELECT value_json FROM platform_settings WHERE key = 'policy'").fetchone()
            if pol is not None:
                return str(json.loads(pol[0] or "{}").get("alert_webhook_url") or "")
    except sqlite3.DatabaseError:
        return ""
    return ""


def _get_alert_qq_secret() -> str:
    path = platform_models.platform_db_path()
    if not path.exists():
        return ""
    try:
        with connect(path) as conn:
            ref_row = conn.execute("SELECT value_json FROM platform_settings WHERE key = 'alert_qq_secret_ref'").fetchone()
            if ref_row is not None:
                ref = str(json.loads(ref_row[0] or '""'))
                if ref:
                    return secret_store.get_secret(ref, path)
            legacy_row = conn.execute("SELECT value_json FROM platform_settings WHERE key = 'alert_qq_app_secret'").fetchone()
            return str(json.loads(legacy_row[0] or '""')) if legacy_row else ""
    except (sqlite3.DatabaseError, secret_store.SecretStoreUnavailable):
        return ""


def save_platform_policy(values: dict[str, Any]) -> dict[str, Any]:
    path = platform_models.ensure_platform_db()
    _ensure_ops_schema(path)
    current = get_platform_policy()
    current_webhook = _get_alert_webhook_url()
    secret_input = values.get("alert_qq_app_secret")
    clear_secret = bool(values.get("clear_alert_qq_app_secret"))
    webhook_input = values.get("alert_webhook_url")
    clear_webhook = bool(values.get("clear_alert_webhook_url"))

    next_webhook = current_webhook
    if clear_webhook:
        next_webhook = ""
    elif isinstance(webhook_input, str) and webhook_input.strip():
        next_webhook = _validate_webhook_url(webhook_input, resolve_dns=False)

    merged = {
        **current,
        **{k: v for k, v in values.items() if k in DEFAULT_POLICY},
    }
    qq_secret_configured = current["alert_qq_secret_configured"]
    new_secret_ref: str | None = None
    old_secret_ref = ""
    with connect(path) as conn:
        ref_row = conn.execute("SELECT value_json FROM platform_settings WHERE key = 'alert_qq_secret_ref'").fetchone()
        if ref_row:
            old_secret_ref = str(json.loads(ref_row[0] or '""'))

    if clear_secret:
        qq_secret_configured = False
    elif isinstance(secret_input, str) and secret_input.strip():
        new_secret_ref = secret_store.create_model_api_key(secret_input.strip(), "platform-alert-qq", path)
        qq_secret_configured = True

    normalized = _normalize_policy(merged, qq_secret_configured=qq_secret_configured, webhook_url=next_webhook)
    persisted = {k: normalized[k] for k in DEFAULT_POLICY}
    with connect(path) as conn:
        conn.execute(
            """INSERT INTO platform_settings (key, value_json, updated_at)
               VALUES ('policy', ?, CURRENT_TIMESTAMP)
               ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=CURRENT_TIMESTAMP""",
            (json.dumps(persisted, ensure_ascii=False),),
        )
        if clear_webhook:
            conn.execute("DELETE FROM platform_settings WHERE key = 'alert_webhook_url_raw'")
        elif isinstance(webhook_input, str) and webhook_input.strip():
            conn.execute(
                """INSERT INTO platform_settings (key, value_json, updated_at)
                   VALUES ('alert_webhook_url_raw', ?, CURRENT_TIMESTAMP)
                   ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=CURRENT_TIMESTAMP""",
                (json.dumps(next_webhook),),
            )
        if clear_secret:
            conn.execute("DELETE FROM platform_settings WHERE key IN ('alert_qq_secret_ref', 'alert_qq_app_secret')")
        elif new_secret_ref is not None:
            conn.execute(
                """INSERT INTO platform_settings (key, value_json, updated_at)
                   VALUES ('alert_qq_secret_ref', ?, CURRENT_TIMESTAMP)
                   ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=CURRENT_TIMESTAMP""",
                (json.dumps(new_secret_ref),),
            )
            conn.execute("DELETE FROM platform_settings WHERE key = 'alert_qq_app_secret'")
    if (clear_secret or new_secret_ref is not None) and old_secret_ref:
        try:
            secret_store.delete_secret(old_secret_ref, path)
        except secret_store.SecretStoreUnavailable:
            pass
    invalidate_policy_cache()
    return normalized


def is_registration_open() -> bool:
    return bool(get_platform_policy()["registration_open"])


def is_registration_invite_only() -> bool:
    return bool(get_platform_policy().get("registration_invite_only", False))


def can_user_access_platform_models(user_id: int | None) -> bool:
    """判断用户是否可见并使用平台共享模型；关闭共享时仅活跃管理员可见。"""
    if get_platform_policy()["allow_platform_models_for_users"]:
        return True
    if user_id is None:
        return False
    with connect(auth_db_path()) as conn:
        row = conn.execute("SELECT role, status FROM users WHERE id = ?", (user_id,)).fetchone()
    return bool(row and row["role"] == "admin" and row["status"] == "active")


def get_public_announcement() -> dict[str, Any]:
    policy = get_platform_policy()
    if not policy["announcement_enabled"] or (not policy["announcement_title"] and not policy["announcement_body"]):
        return {"enabled": False, "title": "", "body": "", "level": "info"}
    return {
        "enabled": True,
        "title": policy["announcement_title"],
        "body": policy["announcement_body"],
        "level": policy["announcement_level"],
    }


def _today_str() -> str:
    return datetime.now(_BIZ_TZ).strftime("%Y-%m-%d")


def _today_date() -> date:
    return datetime.now(_BIZ_TZ).date()


def _now_hour_str() -> str:
    return datetime.now(_BIZ_TZ).strftime("%Y-%m-%d %H")


def check_platform_quota(user_id: int | None) -> None:
    """在解析平台模型凭证前校验全站共享开关与全站/单用户当日配额（北京时间自然日）。"""
    policy = get_platform_policy()
    if not policy["allow_platform_models_for_users"] and not can_user_access_platform_models(user_id):
        raise PlatformQuotaExceeded("rate_limited", "管理员已暂时关闭平台共享模型，请在设置中使用自有模型")

    has_limits = any(
        policy[key] is not None
        for key in (
            "global_daily_call_limit",
            "global_daily_token_limit",
            "global_daily_cost_limit_usd",
            "user_daily_call_limit",
            "user_daily_token_limit",
        )
    )
    if not has_limits:
        return
    path = platform_models.platform_db_path()
    if not path.exists():
        return
    today = _today_str()
    try:
        _ensure_ops_schema(path)
        with connect(path) as conn:
            g = conn.execute(
                """SELECT COALESCE(SUM(calls), 0) AS calls,
                          COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
                          COALESCE(SUM(cost_usd), 0.0) AS cost_usd
                   FROM platform_usage_all WHERE day = ?""",
                (today,),
            ).fetchone()
            if policy["global_daily_call_limit"] is not None and int(g["calls"]) >= policy["global_daily_call_limit"]:
                raise PlatformQuotaExceeded("rate_limited", "今日全站平台模型调用次数已达上限，请明日再试或配置自有模型")
            if policy["global_daily_token_limit"] is not None and int(g["tokens"]) >= policy["global_daily_token_limit"]:
                raise PlatformQuotaExceeded("rate_limited", "今日全站平台模型 Token 额度已达上限，请明日再试或配置自有模型")
            if policy["global_daily_cost_limit_usd"] is not None and float(g["cost_usd"]) >= policy["global_daily_cost_limit_usd"]:
                raise PlatformQuotaExceeded("rate_limited", "今日全站平台模型费用预算已达上限，请明日再试或配置自有模型")
            if user_id is not None and (policy["user_daily_call_limit"] is not None or policy["user_daily_token_limit"] is not None):
                u = conn.execute(
                    """SELECT COALESCE(SUM(calls), 0) AS calls,
                              COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
                       FROM platform_usage_all WHERE day = ? AND user_id = ?""",
                    (today, user_id),
                ).fetchone()
                if policy["user_daily_call_limit"] is not None and int(u["calls"]) >= policy["user_daily_call_limit"]:
                    raise PlatformQuotaExceeded("rate_limited", "您今日平台模型调用次数已达上限，请明日再试或配置自有模型")
                if policy["user_daily_token_limit"] is not None and int(u["tokens"]) >= policy["user_daily_token_limit"]:
                    raise PlatformQuotaExceeded("rate_limited", "您今日平台模型 Token 额度已达上限，请明日再试或配置自有模型")
    except sqlite3.OperationalError:
        return


@contextmanager
def media_charge(connection: dict[str, Any], operation_id: str, kind: Literal["image", "video"], quantity: int) -> Iterator[None]:
    """在付费媒体调用前占用平台额度并记账，上游确认拒绝时撤销。

    只应包住发给上游的那次调用。自带模型直接放行。超时、5xx、崩溃等结果不明的情况保留记录。

    Args:
        connection: 本次调用使用的模型连接。
        operation_id: 图片操作编号或视频任务编号，同一用户同一类型重复占用只记一行。
        kind: 媒体类型。
        quantity: 图片张数或视频秒数。

    Raises:
        PlatformQuotaExceeded: 超过全站或单用户次数上限，或本次费用会越过全站费用上限。
    """
    if not platform_models.is_platform_id(connection.get("profile_id")):
        yield
        return
    path = platform_models.platform_db_path()
    _ensure_ops_schema(path)
    policy = get_platform_policy()
    user_id = int(current_user_id() or 0)
    # 操作编号由客户端提供，加上用户和类型前缀，避免撞号后沿用别人的台账行而免记账。
    charge_id = f"{user_id}:{kind}:{operation_id}"
    today = _today_str()
    with connect(path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        inserted = conn.execute("SELECT 1 FROM platform_media_charges WHERE operation_id = ?", (charge_id,)).fetchone() is None
        if inserted:
            price = conn.execute(
                "SELECT unit_price_usd FROM platform_media_prices WHERE profile_id = ? AND kind = ?",
                (connection["profile_id"].removeprefix(platform_models.PREFIX), kind),
            ).fetchone()
            # 未定价时费用留空：只计次数，不受费用上限拦截。
            cost = None if price is None else price[0] * quantity
            used = conn.execute(
                "SELECT COUNT(*), COALESCE(SUM(user_id = ?), 0) FROM platform_media_charges WHERE day = ? AND kind = ?",
                (user_id, today, kind),
            ).fetchone()
            label = "生图" if kind == "image" else "视频生成"
            if policy[f"global_daily_{kind}_limit"] is not None and used[0] >= policy[f"global_daily_{kind}_limit"]:
                raise PlatformQuotaExceeded("rate_limited", f"今日全站平台模型{label}次数已达上限，请明日再试或配置自有模型")
            if policy[f"user_daily_{kind}_limit"] is not None and used[1] >= policy[f"user_daily_{kind}_limit"]:
                raise PlatformQuotaExceeded("rate_limited", f"您今日平台模型{label}次数已达上限，请明日再试或配置自有模型")
            if policy["global_daily_cost_limit_usd"] is not None and cost is not None and round(conn.execute(
                "SELECT COALESCE(SUM(cost_usd), 0) FROM platform_usage_all WHERE day = ?", (today,),
            ).fetchone()[0] + cost, 6) > policy["global_daily_cost_limit_usd"]:
                raise PlatformQuotaExceeded("rate_limited", "今日全站平台模型费用预算不足以完成本次生成，请明日再试或配置自有模型")
            conn.execute(
                "INSERT INTO platform_media_charges (operation_id, day, user_id, profile_id, model_name, kind, quantity, cost_usd) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (charge_id, today, user_id, connection["profile_id"], connection["model_name"], kind, quantity, cost),
            )
    try:
        yield
    except Exception as exc:
        # 图片适配器把上游错误包成 ModelProviderError，是否确认拒绝要看原始 APIError。
        cause = exc.__cause__ if isinstance(exc, ModelProviderError) else None
        error = image_request_error(cause) if isinstance(cause, APIError) else exc
        # 沿用的旧行可能对应一次已执行的调用，只撤销本次插入的行。
        if inserted and isinstance(error, (ImageRequestError, VideoRequestError)) and error.definitely_rejected:
            with connect(path) as conn:
                conn.execute("DELETE FROM platform_media_charges WHERE operation_id = ?", (charge_id,))
        raise


def list_media_prices() -> list[dict[str, Any]]:
    """返回平台媒体模型单价：图片按张，视频按秒。"""
    path = platform_models.ensure_platform_db()
    _ensure_ops_schema(path)
    with connect(path) as conn:
        return [dict(row) for row in conn.execute(
            "SELECT profile_id, kind, unit_price_usd FROM platform_media_prices ORDER BY profile_id, kind")]


def save_media_price(profile_id: str, kind: Literal["image", "video"], unit_price_usd: float | None) -> None:
    """设置一个平台模型的媒体单价，传 None 表示清除；profile_id 不带 ``platform:`` 前缀。"""
    path = platform_models.ensure_platform_db()
    _ensure_ops_schema(path)
    with connect(path) as conn:
        if unit_price_usd is None:
            conn.execute("DELETE FROM platform_media_prices WHERE profile_id = ? AND kind = ?", (profile_id, kind))
            return
        conn.execute(
            "INSERT OR REPLACE INTO platform_media_prices (profile_id, kind, unit_price_usd) VALUES (?, ?, ?)",
            (profile_id, kind, unit_price_usd),
        )


def record_platform_usage_event(
    *,
    user_id: int | None,
    profile_id: str,
    model_name: str,
    status: str,
    latency_ms: int,
    input_tokens: int,
    output_tokens: int,
    cost_usd: float | None,
    error_code: str = "",
    day: str | None = None,
) -> None:
    """将单次平台模型调用同步累加至平台日汇总与小时健康表，并在满足告警阈值时异步触发告警。"""
    path = platform_models.ensure_platform_db()
    _ensure_ops_schema(path)
    target_day = day or _today_str()
    target_hour = f"{day} 00" if day else _now_hour_str()
    uid = int(user_id or 0)
    is_error = status != "success"
    bare_profile_id = str(profile_id).removeprefix(platform_models.PREFIX)
    err_key = (error_code or "unknown_error") if is_error else ""
    now_utc_text = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    lat = 0 if is_error else max(0, int(latency_ms))
    succ = 0 if is_error else 1

    key = str(path.resolve())
    now_mono = time.monotonic()
    should_prune = False
    with _alert_lock:
        last_prune = _last_health_prune.get(key)
        if last_prune is None or now_mono - last_prune >= _HEALTH_PRUNE_INTERVAL_SECONDS:
            _last_health_prune[key] = now_mono
            should_prune = True

    with connect(path) as conn:
        conn.execute(
            """INSERT INTO platform_usage_daily (
                   day, user_id, profile_id, model_name,
                   calls, errors, input_tokens, output_tokens, cost_usd, latency_ms_sum, success_calls
               ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(day, user_id, profile_id, model_name) DO UPDATE SET
                   calls = calls + 1,
                   errors = errors + excluded.errors,
                   input_tokens = input_tokens + excluded.input_tokens,
                   output_tokens = output_tokens + excluded.output_tokens,
                   cost_usd = CASE
                       WHEN excluded.cost_usd IS NULL THEN platform_usage_daily.cost_usd
                       ELSE COALESCE(platform_usage_daily.cost_usd, 0.0) + excluded.cost_usd
                   END,
                   latency_ms_sum = latency_ms_sum + excluded.latency_ms_sum,
                   success_calls = success_calls + excluded.success_calls""",
            (
                target_day,
                uid,
                profile_id,
                model_name,
                1 if is_error else 0,
                max(0, int(input_tokens)),
                max(0, int(output_tokens)),
                cost_usd,
                lat,
                succ,
            ),
        )
        conn.execute(
            """INSERT INTO platform_health_hourly (
                   hour, profile_id, error_code, calls, errors, latency_ms_sum, success_calls, last_error_at
               ) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
               ON CONFLICT(hour, profile_id, error_code) DO UPDATE SET
                   calls = calls + 1,
                   errors = errors + excluded.errors,
                   latency_ms_sum = latency_ms_sum + excluded.latency_ms_sum,
                   success_calls = success_calls + excluded.success_calls,
                   last_error_at = CASE
                       WHEN excluded.last_error_at != '' THEN excluded.last_error_at
                       ELSE platform_health_hourly.last_error_at
                   END""",
            (target_hour, bare_profile_id, err_key, 1 if is_error else 0, lat, succ, now_utc_text if is_error else ""),
        )
        if should_prune:
            prune_hour = (datetime.now(_BIZ_TZ) - timedelta(days=7)).strftime("%Y-%m-%d %H")
            conn.execute("DELETE FROM platform_health_hourly WHERE hour < ?", (prune_hour,))

    with _alert_lock:
        window = _event_window.setdefault(key, deque(maxlen=5000))
        window.append((now_mono, is_error))
    if is_error:
        maybe_trigger_error_alert(background=True)


def ensure_usage_backfilled() -> None:
    """将各用户工作区尚未归档的历史平台事件一次性回填到日汇总与小时健康表。"""
    path = platform_models.ensure_platform_db()
    _ensure_ops_schema(path)
    with connect(path) as conn:
        if conn.execute("SELECT 1 FROM platform_settings WHERE key = 'usage_backfilled_v2'").fetchone() is not None:
            return
    with connect(auth_db_path()) as conn:
        user_ids = [int(row[0]) for row in conn.execute("SELECT id FROM users ORDER BY id")]
    daily_rows: list[tuple[str, int, str, str, int, int, int, int, float | None, int, int]] = []
    hourly_acc: dict[tuple[str, str, str], list[Any]] = {}
    cutoff_hour = (datetime.now(_BIZ_TZ) - timedelta(days=7)).strftime("%Y-%m-%d %H")

    for uid in user_ids:
        ws_db = workspace_db_path(workspace_root_for(uid))
        if not ws_db.exists():
            continue
        with connect(ws_db) as ws_conn:
            for row in ws_conn.execute(
                """SELECT date(created_at, '+8 hours') AS day,
                          profile_id,
                          model_name,
                          COUNT(*) AS calls,
                          COALESCE(SUM(status != 'success'), 0) AS errors,
                          COALESCE(SUM(input_tokens), 0) AS input_tokens,
                          COALESCE(SUM(output_tokens), 0) AS output_tokens,
                          SUM(cost_usd) AS cost_usd,
                          COALESCE(SUM(CASE WHEN status = 'success' THEN latency_ms ELSE 0 END), 0) AS latency_ms_sum,
                          COALESCE(SUM(status = 'success'), 0) AS success_calls
                   FROM model_service_events
                   WHERE profile_id LIKE 'platform:%'
                     AND request_kind != 'transport_attempt'
                     AND date(created_at, '+8 hours') IS NOT NULL
                   GROUP BY date(created_at, '+8 hours'), profile_id, model_name"""
            ):
                daily_rows.append((
                    str(row["day"]),
                    uid,
                    str(row["profile_id"]),
                    str(row["model_name"]),
                    int(row["calls"]),
                    int(row["errors"]),
                    int(row["input_tokens"]),
                    int(row["output_tokens"]),
                    float(row["cost_usd"]) if row["cost_usd"] is not None else None,
                    int(row["latency_ms_sum"]),
                    int(row["success_calls"]),
                ))
            for hrow in ws_conn.execute(
                """SELECT strftime('%Y-%m-%d %H', created_at, '+8 hours') AS hour,
                          profile_id,
                          CASE WHEN status != 'success' THEN COALESCE(NULLIF(error_code, ''), 'unknown_error') ELSE '' END AS err_key,
                          COUNT(*) AS calls,
                          COALESCE(SUM(status != 'success'), 0) AS errors,
                          COALESCE(SUM(CASE WHEN status = 'success' THEN latency_ms ELSE 0 END), 0) AS latency_ms_sum,
                          COALESCE(SUM(status = 'success'), 0) AS success_calls,
                          MAX(CASE WHEN status != 'success' THEN created_at ELSE '' END) AS last_error_at
                   FROM model_service_events
                   WHERE profile_id LIKE 'platform:%'
                     AND request_kind != 'transport_attempt'
                     AND strftime('%Y-%m-%d %H', created_at, '+8 hours') >= ?
                   GROUP BY hour, profile_id, err_key""",
                (cutoff_hour,),
            ):
                hkey = (str(hrow["hour"]), str(hrow["profile_id"]).removeprefix(platform_models.PREFIX), str(hrow["err_key"]))
                bucket = hourly_acc.setdefault(hkey, [0, 0, 0, 0, ""])
                bucket[0] += int(hrow["calls"])
                bucket[1] += int(hrow["errors"])
                bucket[2] += int(hrow["latency_ms_sum"])
                bucket[3] += int(hrow["success_calls"])
                if hrow["last_error_at"] and str(hrow["last_error_at"]) > bucket[4]:
                    bucket[4] = str(hrow["last_error_at"])

    hourly_rows = [(k[0], k[1], k[2], v[0], v[1], v[2], v[3], v[4]) for k, v in hourly_acc.items()]
    with connect(path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT 1 FROM platform_settings WHERE key = 'usage_backfilled_v2'").fetchone() is None:
            conn.executemany(
                """INSERT OR IGNORE INTO platform_usage_daily (
                       day, user_id, profile_id, model_name,
                       calls, errors, input_tokens, output_tokens, cost_usd, latency_ms_sum, success_calls
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                daily_rows,
            )
            conn.executemany(
                """INSERT OR IGNORE INTO platform_health_hourly (
                       hour, profile_id, error_code, calls, errors, latency_ms_sum, success_calls, last_error_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                hourly_rows,
            )
            conn.execute(
                "INSERT OR REPLACE INTO platform_settings (key, value_json) VALUES ('usage_backfilled_v2', 'true')"
            )


def query_platform_health(hours: int = 24) -> dict[str, dict[str, Any]]:
    """从平台库小时桶汇总近 hours 小时的模型调用健康指标（不扫描用户工作区）。"""
    from .observability.model_monitor import ERROR_LABELS

    window_hours = min(max(hours, 1), 168)
    ensure_usage_backfilled()
    cutoff_hour = (datetime.now(_BIZ_TZ) - timedelta(hours=window_hours - 1)).strftime("%Y-%m-%d %H")
    path = platform_models.platform_db_path()
    acc: dict[str, dict[str, Any]] = {}
    with connect(path) as conn:
        for row in conn.execute(
            """SELECT profile_id, error_code,
                      COALESCE(SUM(calls), 0) AS calls,
                      COALESCE(SUM(errors), 0) AS errors,
                      COALESCE(SUM(latency_ms_sum), 0) AS latency_ms_sum,
                      COALESCE(SUM(success_calls), 0) AS success_calls,
                      MAX(last_error_at) AS last_error_at
               FROM platform_health_hourly
               WHERE hour >= ?
               GROUP BY profile_id, error_code""",
            (cutoff_hour,),
        ):
            pid = str(row["profile_id"])
            bucket = acc.setdefault(pid, {"calls": 0, "errors": 0, "latency_sum": 0, "success_calls": 0, "last_error_at": "", "error_counts": {}})
            bucket["calls"] += int(row["calls"])
            bucket["errors"] += int(row["errors"])
            bucket["latency_sum"] += int(row["latency_ms_sum"])
            bucket["success_calls"] += int(row["success_calls"])
            if row["last_error_at"] and str(row["last_error_at"]) > bucket["last_error_at"]:
                bucket["last_error_at"] = str(row["last_error_at"])
            if int(row["errors"]) > 0 and row["error_code"]:
                code = str(row["error_code"])
                bucket["error_counts"][code] = bucket["error_counts"].get(code, 0) + int(row["errors"])

    health: dict[str, dict[str, Any]] = {}
    for pid, bucket in acc.items():
        calls = bucket["calls"]
        success_calls = bucket["success_calls"]
        sorted_errors = sorted(bucket["error_counts"].items(), key=lambda item: item[1], reverse=True)
        health[pid] = {
            "calls": calls,
            "errors": bucket["errors"],
            "success_rate": round(success_calls / calls * 100, 1) if calls else None,
            "avg_latency_ms": round(bucket["latency_sum"] / success_calls) if success_calls else None,
            "last_error_at": bucket["last_error_at"] or None,
            "error_breakdown": [
                {"code": code, "label": ERROR_LABELS.get(code, "其他异常"), "count": count}
                for code, count in sorted_errors
            ],
        }
    return health


def _resolve_date_range(days: int, start: str, end: str) -> tuple[str, str]:
    if start.strip() or end.strip():
        try:
            start_d = date.fromisoformat(start.strip()) if start.strip() else date.fromisoformat(end.strip()) - timedelta(days=max(days, 1) - 1)
            end_d = date.fromisoformat(end.strip()) if end.strip() else _today_date()
        except ValueError as exc:
            raise ValueError("日期格式无效，应为 YYYY-MM-DD") from exc
        if start_d > end_d:
            raise ValueError("开始日期不能晚于结束日期")
        if (end_d - start_d).days > 366:
            raise ValueError("单次查询跨度不能超过 366 天")
        return start_d.isoformat(), end_d.isoformat()
    clamped = min(max(days, 1), 365)
    end_d = _today_date()
    start_d = end_d - timedelta(days=clamped - 1)
    return start_d.isoformat(), end_d.isoformat()


def query_usage_report(*, days: int = 30, start: str = "", end: str = "") -> dict[str, Any]:
    start_date, end_date = _resolve_date_range(days, start, end)
    ensure_usage_backfilled()
    path = platform_models.platform_db_path()
    with connect(path) as conn:
        daily_rows = {
            str(row["day"]): dict(row)
            for row in conn.execute(
                """SELECT day,
                          COALESCE(SUM(calls), 0) AS calls,
                          COALESCE(SUM(errors), 0) AS errors,
                          COALESCE(SUM(input_tokens), 0) AS input_tokens,
                          COALESCE(SUM(output_tokens), 0) AS output_tokens,
                          SUM(cost_usd) AS cost_usd
                   FROM platform_usage_all
                   WHERE day >= ? AND day <= ?
                   GROUP BY day
                   ORDER BY day ASC""",
                (start_date, end_date),
            )
        }
        grouped = [
            dict(row)
            for row in conn.execute(
                """SELECT user_id, profile_id, model_name,
                          COALESCE(SUM(calls), 0) AS calls,
                          COALESCE(SUM(errors), 0) AS errors,
                          COALESCE(SUM(input_tokens), 0) AS input_tokens,
                          COALESCE(SUM(output_tokens), 0) AS output_tokens,
                          SUM(cost_usd) AS cost_usd,
                          COALESCE(SUM(latency_ms_sum), 0) AS latency_ms_sum,
                          COALESCE(SUM(success_calls), 0) AS success_calls
                   FROM platform_usage_all
                   WHERE day >= ? AND day <= ?
                   GROUP BY user_id, profile_id, model_name
                   ORDER BY calls DESC, user_id ASC""",
                (start_date, end_date),
            )
        ]

    with connect(auth_db_path()) as conn:
        emails = {int(row["id"]): str(row["email"]) for row in conn.execute("SELECT id, email FROM users")}

    daily: list[dict[str, Any]] = []
    cursor = date.fromisoformat(start_date)
    end_d = date.fromisoformat(end_date)
    while cursor <= end_d:
        key = cursor.isoformat()
        hit = daily_rows.get(key)
        daily.append({
            "day": key,
            "calls": int(hit["calls"]) if hit else 0,
            "errors": int(hit["errors"]) if hit else 0,
            "input_tokens": int(hit["input_tokens"]) if hit else 0,
            "output_tokens": int(hit["output_tokens"]) if hit else 0,
            "cost_usd": round(float(hit["cost_usd"]), 6) if hit and hit["cost_usd"] is not None else 0.0,
        })
        cursor += timedelta(days=1)

    total_calls = 0
    total_errors = 0
    total_in = 0
    total_out = 0
    total_latency = 0
    total_success = 0
    total_cost = 0.0
    has_cost = False
    rows: list[dict[str, Any]] = []
    for item in grouped:
        uid = int(item["user_id"])
        total_calls += int(item["calls"])
        total_errors += int(item["errors"])
        total_in += int(item["input_tokens"])
        total_out += int(item["output_tokens"])
        total_latency += int(item["latency_ms_sum"])
        total_success += int(item["success_calls"])
        cost = round(float(item["cost_usd"]), 6) if item["cost_usd"] is not None else None
        if cost is not None:
            total_cost += cost
            has_cost = True
        rows.append({
            "user_id": uid,
            "email": emails.get(uid, f"用户#{uid}" if uid else "平台/未知"),
            "profile_id": item["profile_id"],
            "model_name": item["model_name"],
            "calls": int(item["calls"]),
            "errors": int(item["errors"]),
            "input_tokens": int(item["input_tokens"]),
            "output_tokens": int(item["output_tokens"]),
            "cost_usd": cost,
        })
    return {
        "start_date": start_date,
        "end_date": end_date,
        "summary": {
            "calls": total_calls,
            "errors": total_errors,
            "success_rate": round((total_calls - total_errors) / total_calls * 100, 1) if total_calls else None,
            "input_tokens": total_in,
            "output_tokens": total_out,
            "cost_usd": round(total_cost, 6) if has_cost else None,
            "avg_latency_ms": round(total_latency / total_success) if total_success else None,
        },
        "daily": daily,
        "rows": rows,
    }


def query_user_usage(user_id: int, days: int = 30) -> dict[str, Any]:
    """汇总单个用户今日平台模型用量（对照单用户每日上限）与近 days 天按模型的用量。"""
    start_date, end_date = _resolve_date_range(days, "", "")
    ensure_usage_backfilled()
    policy = get_platform_policy()
    with connect(platform_models.platform_db_path()) as conn:
        today = conn.execute(
            """SELECT COALESCE(SUM(calls), 0) AS calls,
                      COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
               FROM platform_usage_all WHERE day = ? AND user_id = ?""",
            (_today_str(), user_id),
        ).fetchone()
        media = dict(conn.execute(
            "SELECT kind, COUNT(*) FROM platform_media_charges WHERE day = ? AND user_id = ? GROUP BY kind",
            (_today_str(), user_id),
        ).fetchall())
        rows = [
            {**dict(row), "cost_usd": round(float(row["cost_usd"]), 6) if row["cost_usd"] is not None else None}
            for row in conn.execute(
                """SELECT model_name,
                          SUM(calls) AS calls,
                          SUM(errors) AS errors,
                          SUM(input_tokens) AS input_tokens,
                          SUM(output_tokens) AS output_tokens,
                          SUM(cost_usd) AS cost_usd
                   FROM platform_usage_all
                   WHERE user_id = ? AND day >= ? AND day <= ?
                   GROUP BY model_name
                   ORDER BY calls DESC""",
                (user_id, start_date, end_date),
            )
        ]
    return {
        "start_date": start_date,
        "end_date": end_date,
        "today": {
            "calls": int(today["calls"]),
            "tokens": int(today["tokens"]),
            "call_limit": policy["user_daily_call_limit"],
            "token_limit": policy["user_daily_token_limit"],
            "images": media.get("image", 0),
            "videos": media.get("video", 0),
            "image_limit": policy["user_daily_image_limit"],
            "video_limit": policy["user_daily_video_limit"],
        },
        "rows": rows,
    }


def export_usage_csv(*, days: int = 30, start: str = "", end: str = "") -> str:
    report = query_usage_report(days=days, start=start, end=end)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["开始日期", "结束日期", "用户ID", "用户邮箱", "模型档案", "模型名称", "调用次数", "失败次数", "输入Token", "输出Token", "费用(USD)"])
    for row in report["rows"]:
        writer.writerow([
            report["start_date"],
            report["end_date"],
            row["user_id"],
            csv_safe_cell(row["email"]),
            csv_safe_cell(row["profile_id"]),
            csv_safe_cell(row["model_name"]),
            row["calls"],
            row["errors"],
            row["input_tokens"],
            row["output_tokens"],
            "" if row["cost_usd"] is None else f"{row['cost_usd']:.6f}",
        ])
    return "\ufeff" + buf.getvalue()


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "告警请求不允许重定向", headers, fp)


def _http_post_json(url: str, body: dict[str, Any], headers: dict[str, str] | None = None, timeout: int = 10) -> bytes:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    merged = {"Content-Type": "application/json", "User-Agent": "tuantuan-admin-alert", **(headers or {})}
    req = urllib.request.Request(url, data=data, headers=merged, method="POST")
    opener = urllib.request.build_opener(_NoRedirectHandler())
    with opener.open(req, timeout=timeout) as response:
        return response.read()


def _send_webhook(url: str, payload: dict[str, Any]) -> None:
    validated = _validate_webhook_url(url, resolve_dns=True)
    _http_post_json(validated, payload)


def _send_qq_group(app_id: str, app_secret: str, group_openid: str, text: str) -> None:
    if not app_id or not app_secret or not group_openid:
        raise ValueError("QQ 群告警配置不完整（缺少 AppID、Secret 或 Group OpenID）")
    token_raw = _http_post_json(
        "https://bots.qq.com/app/getAppAccessToken",
        {"appId": app_id, "clientSecret": app_secret},
    )
    access_token = json.loads(token_raw)["access_token"]
    _http_post_json(
        f"{_QQ_API}/v2/groups/{group_openid}/messages",
        {"msg_type": 0, "content": text, "msg_seq": int(time.time()) % 100000},
        headers={"Authorization": f"QQBot {access_token}"},
    )


def _deliver_alert(policy: dict[str, Any], *, error_rate: float, calls: int, errors: int, message: str) -> dict[str, Any]:
    path = platform_models.ensure_platform_db()
    _ensure_ops_schema(path)
    channel = str(policy["alert_channel"])
    status = "sent"
    detail = message
    try:
        if channel == "qq_group":
            _send_qq_group(policy["alert_qq_app_id"], _get_alert_qq_secret(), policy["alert_qq_group_openid"], message)
        else:
            _send_webhook(
                _get_alert_webhook_url(),
                {
                    "service": "tuantuan",
                    "type": "model_error_rate_alert",
                    "error_rate": round(error_rate, 1),
                    "calls": calls,
                    "errors": errors,
                    "message": message,
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                },
            )
    except (urllib.error.URLError, ValueError, KeyError, OSError) as exc:
        status = "failed"
        detail = f"{message}（发送失败：{type(exc).__name__}）"
    with connect(path) as conn:
        cursor = conn.execute(
            """INSERT INTO platform_alert_events (channel, status, error_rate, calls, errors, message)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (channel, status, round(error_rate, 2), calls, errors, detail[:400]),
        )
        row = dict(conn.execute("SELECT * FROM platform_alert_events WHERE id = ?", (cursor.lastrowid,)).fetchone())
    return row


def _persisted_cooldown_active(path: Path, cooldown_minutes: int) -> bool:
    try:
        with connect(path) as conn:
            row = conn.execute(
                "SELECT created_at FROM platform_alert_events WHERE status = 'sent' ORDER BY id DESC LIMIT 1"
            ).fetchone()
    except sqlite3.DatabaseError:
        return False
    if row is None:
        return False
    try:
        last_dt = datetime.strptime(str(row["created_at"]), "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
    except ValueError:
        return False
    return (datetime.now(timezone.utc) - last_dt).total_seconds() < cooldown_minutes * 60


def maybe_trigger_error_alert(*, background: bool = False) -> dict[str, Any] | None:
    """检查滑动窗口错误率；超阈值且过冷却期后发出告警。"""
    policy = get_platform_policy()
    if not policy["alert_enabled"]:
        return None
    path = platform_models.platform_db_path()
    key = str(path.resolve())
    now = time.monotonic()
    window_sec = policy["alert_window_minutes"] * 60
    cooldown_sec = policy["alert_cooldown_minutes"] * 60
    with _alert_lock:
        events = _event_window.get(key)
        if not events:
            return None
        recent = [err for ts, err in events if now - ts <= window_sec]
        calls = len(recent)
        errors = sum(1 for err in recent if err)
        if calls < policy["alert_min_calls"]:
            return None
        rate = errors / calls * 100.0
        if rate < policy["alert_error_rate_threshold"]:
            return None
        last = _last_alert_monotonic.get(key)
        if last is not None and now - last < cooldown_sec:
            return None
        if last is None and path.exists() and _persisted_cooldown_active(path, policy["alert_cooldown_minutes"]):
            _last_alert_monotonic[key] = now
            return None
        _last_alert_monotonic[key] = now

    message = (
        f"【团团平台模型告警】近 {policy['alert_window_minutes']} 分钟内调用 {calls} 次，失败 {errors} 次，"
        f"错误率 {rate:.1f}%（阈值 {policy['alert_error_rate_threshold']:.1f}%）。"
    )
    if background:
        threading.Thread(
            target=_deliver_alert,
            args=(policy,),
            kwargs={"error_rate": rate, "calls": calls, "errors": errors, "message": message},
            daemon=True,
        ).start()
        return None
    return _deliver_alert(policy, error_rate=rate, calls=calls, errors=errors, message=message)


def send_test_alert() -> dict[str, Any]:
    policy = get_platform_policy()
    return _deliver_alert(
        policy,
        error_rate=0.0,
        calls=0,
        errors=0,
        message="【团团控制台】这是一条测试告警，用于验证 Webhook / QQ 群告警通道连通性。",
    )


def list_alert_history(limit: int = 30) -> list[dict[str, Any]]:
    path = platform_models.ensure_platform_db()
    _ensure_ops_schema(path)
    with connect(path) as conn:
        return [
            dict(row)
            for row in conn.execute(
                "SELECT id, channel, status, error_rate, calls, errors, message, created_at FROM platform_alert_events ORDER BY id DESC LIMIT ?",
                (min(max(limit, 1), 100),),
            )
        ]


def _dir_size(path: Path) -> int:
    if not path.exists():
        return 0
    if path.is_file():
        try:
            return path.stat().st_size
        except OSError:
            return 0
    total = 0
    for root, _, files in os.walk(path):
        for name in files:
            try:
                total += (Path(root) / name).stat().st_size
            except OSError:
                continue
    return total


def _sqlite_size(db_file: Path) -> int:
    return sum(_dir_size(Path(f"{db_file}{suffix}")) for suffix in ("", "-wal", "-shm"))


def collect_storage_stats(*, force: bool = False) -> dict[str, Any]:
    root = data_dir()
    cache_key = str(root.resolve())
    now = time.monotonic()
    if not force:
        with _cache_lock:
            cached = _storage_cache.get(cache_key)
            if cached is not None and now - cached[0] < _STORAGE_CACHE_TTL_SECONDS:
                return dict(cached[1])

    auth_bytes = _sqlite_size(auth_db_path())
    platform_bytes = _dir_size(root / "platform")
    avatars_bytes = _dir_size(root / "avatars")

    with connect(auth_db_path()) as conn:
        emails = {int(row["id"]): str(row["email"]) for row in conn.execute("SELECT id, email FROM users")}

    ws_root = workspaces_dir()
    workspaces: list[dict[str, Any]] = []
    workspaces_total = 0
    if ws_root.exists():
        for entry in ws_root.iterdir():
            if not entry.is_dir():
                continue
            try:
                uid = int(entry.name)
            except ValueError:
                continue
            ws_total = _dir_size(entry)
            db_bytes = _sqlite_size(workspace_db_path(entry))
            attachments_bytes = _dir_size(entry / "attachments")
            other_bytes = max(0, ws_total - db_bytes - attachments_bytes)
            workspaces_total += ws_total
            workspaces.append({
                "user_id": uid,
                "email": emails.get(uid, f"用户#{uid}"),
                "total_bytes": ws_total,
                "db_bytes": db_bytes,
                "attachments_bytes": attachments_bytes,
                "other_bytes": other_bytes,
            })
    workspaces.sort(key=lambda item: item["total_bytes"], reverse=True)
    result = {
        "total_bytes": auth_bytes + platform_bytes + avatars_bytes + workspaces_total,
        "auth_db_bytes": auth_bytes,
        "platform_db_bytes": platform_bytes,
        "avatars_bytes": avatars_bytes,
        "workspaces_total_bytes": workspaces_total,
        "workspaces": workspaces,
    }
    with _cache_lock:
        _storage_cache[cache_key] = (now, result)
    return dict(result)


def _reclaim_db(db_file: Path, *, vacuum: bool) -> bool:
    """在线回收 WAL；可选短超时执行 VACUUM，锁忙时安全跳过以免阻塞主服务。"""
    if not db_file.exists():
        return True
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(db_file, isolation_level=None, timeout=2.0)
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        if vacuum:
            conn.execute("VACUUM")
        return True
    except sqlite3.OperationalError:
        return False
    finally:
        if conn is not None:
            conn.close()


def run_storage_cleanup(
    *,
    prune_model_events: bool = True,
    older_than_days: int = 30,
    prune_expired_sessions: bool = True,
    vacuum_dbs: bool = False,
) -> dict[str, Any]:
    """安全清理超期日志与过期认证记录，不删除用户文档、附件、对话或记忆。"""
    days = max(older_than_days, 7)
    if prune_model_events:
        ensure_usage_backfilled()
    before = collect_storage_stats(force=True)["total_bytes"]
    deleted_events = 0
    deleted_auth = 0
    skipped_locked_dbs = 0
    now = int(time.time())
    now_float = time.time()

    if prune_expired_sessions:
        with connect(auth_db_path()) as conn:
            deleted_auth += int(conn.execute("DELETE FROM auth_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL", (now,)).rowcount)
            deleted_auth += int(conn.execute("DELETE FROM auth_login_attempts WHERE window_expires_at <= ?", (now,)).rowcount)
            deleted_auth += int(conn.execute("DELETE FROM auth_qq_flows WHERE expires_at <= ?", (now,)).rowcount)
            deleted_auth += int(conn.execute("DELETE FROM auth_email_otp_challenges WHERE expires_at <= ?", (now_float,)).rowcount)
            deleted_auth += int(conn.execute("DELETE FROM auth_email_otp_registrations WHERE expires_at <= ?", (now_float,)).rowcount)
            try:
                deleted_auth += int(
                    conn.execute(
                        "DELETE FROM auth_password_reset_tokens WHERE expires_at <= ? OR used_at IS NOT NULL",
                        (now,),
                    ).rowcount
                )
                deleted_auth += int(
                    conn.execute(
                        "DELETE FROM auth_register_attempts WHERE attempted_at <= ?",
                        (now_float - 3600,),
                    ).rowcount
                )
            except sqlite3.OperationalError:
                pass
        if not _reclaim_db(auth_db_path(), vacuum=vacuum_dbs):
            skipped_locked_dbs += 1

    ws_root = workspaces_dir()
    if ws_root.exists():
        for entry in ws_root.iterdir():
            if not entry.is_dir():
                continue
            ws_db = workspace_db_path(entry)
            if not ws_db.exists():
                continue
            if prune_model_events:
                with connect(ws_db) as conn:
                    deleted_events += int(
                        conn.execute("DELETE FROM model_service_events WHERE created_at < datetime('now', ?)", (f"-{days} days",)).rowcount
                    )
            if not _reclaim_db(ws_db, vacuum=vacuum_dbs):
                skipped_locked_dbs += 1

    if not _reclaim_db(platform_models.platform_db_path(), vacuum=vacuum_dbs):
        skipped_locked_dbs += 1

    after = collect_storage_stats(force=True)["total_bytes"]
    return {
        "deleted_model_events": deleted_events,
        "deleted_auth_records": deleted_auth,
        "skipped_locked_dbs": skipped_locked_dbs,
        "freed_bytes": max(0, before - after),
        "after_bytes": after,
    }


def reset_runtime_state() -> None:
    """仅供测试重置内存告警窗口、schema 与策略缓存。"""
    invalidate_policy_cache()
    with _cache_lock:
        _schema_cache.clear()
        _storage_cache.clear()
    with _alert_lock:
        _event_window.clear()
        _last_alert_monotonic.clear()
        _last_health_prune.clear()
