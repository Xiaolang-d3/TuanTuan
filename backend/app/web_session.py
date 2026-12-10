"""网页 Cookie 会话和桌面 Bearer 共用签名、到期及撤销逻辑。"""
from __future__ import annotations

import json
import time
from typing import Any

from fastapi import HTTPException, Request, Response

from .auth import _decode, _token_hash
from .branding import env
from .config import get_settings

WEB_SESSION_TTL = 24 * 60 * 60
_SESSION_HEADER = "X-Tuantuan-Session"
_COOKIE = "tuantuan_session"
_SECURE_COOKIE = "__Host-tuantu-session"


def resolve_web_session_ttl(remember_me: bool) -> tuple[int, int]:
    """返回网页会话的本次有效期与滑动续期上限（秒）。"""
    if not remember_me:
        return WEB_SESSION_TTL, WEB_SESSION_TTL
    settings = get_settings()
    ttl = settings.web_session_remember_ttl_seconds
    return ttl, max(ttl, settings.web_session_max_ttl_seconds)


def _web_session_header(request: Request) -> str | None:
    value = request.headers.get(_SESSION_HEADER)
    if value is None:
        return None
    site = request.headers.get("Sec-Fetch-Site")
    origin = request.headers.get("Origin")
    if site is not None and site != "same-origin":
        raise HTTPException(403, "请在团团网站内操作")
    if site is None and origin is not None and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "请在团团网站内操作")
    return value


def wants_web_session(request: Request) -> bool:
    """识别网页登录或恢复会话的请求标记，跨源请求返回 HTTP 403。"""
    return _web_session_header(request) == "cookie"


def _secure(request: Request) -> bool:
    # 托管服务在本机收到反代的 HTTP 请求，浏览器侧仍使用 HTTPS。
    return (request.url.scheme == "https" or request.headers.get("Origin", "").startswith("https://")
            or env("TUANTUAN_DEPLOYMENT_MODE", "local").strip().lower() == "hosted")


def _cookie(request: Request) -> str | None:
    return request.cookies.get(_SECURE_COOKIE) or (None if _secure(request) else request.cookies.get(_COOKIE))


def request_authorization(request: Request) -> str | None:
    """读取客户端原有 Bearer，或把与标签页匹配的 Cookie 转为内部 Bearer。"""
    authorization = request.headers.get("Authorization")
    if authorization is not None:
        return authorization
    session_id = _web_session_header(request)
    if session_id is None:
        return None
    token = _cookie(request)
    if token is None:
        return None
    if session_id == _token_hash(token) or (session_id == "cookie" and request.method == "GET" and request.url.path == "/auth/me"):
        return f"Bearer {token}"
    return None


def web_session_expiry(token: str) -> int:
    """读取已签发或验证通过的会话令牌的到期时间（Unix 秒）。"""
    return json.loads(_decode(token.partition(".")[0]))["exp"]


def web_session_payload(token: str, user: dict[str, Any]) -> dict[str, Any]:
    """返回账号、到期时间和只用于区分浏览器标签页会话的令牌摘要。"""
    return {"user": user, "session_id": _token_hash(token), "expires_at": web_session_expiry(token)}


def set_web_session(request: Request, response: Response, token: str) -> None:
    """将已签发的令牌设为 HttpOnly Cookie，保留服务端的到期时间。"""
    secure = _secure(request)
    response.set_cookie(
        _SECURE_COOKIE if secure else _COOKIE, token, max_age=max(0, web_session_expiry(token) - int(time.time())),
        path="/", httponly=True, secure=secure, samesite="lax",
    )


def clear_web_session(request: Request, response: Response) -> None:
    """删除用于当前认证的 Cookie，使用与签发一致的属性。"""
    secure = _SECURE_COOKIE in request.cookies
    response.delete_cookie(_SECURE_COOKIE if secure else _COOKIE, path="/", httponly=True, secure=secure, samesite="lax")
