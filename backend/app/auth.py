from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import tempfile
import sqlite3
import time
from pathlib import Path
from typing import Any, Callable

import httpx
from fastapi import HTTPException, status

from .client_ip import mask_ip_hint, summarize_user_agent
from .config import get_settings
from .db import connect
from . import email_otp
from .workspace import auth_db_path, data_dir, ensure_workspace, init_auth_db
from .password_policy import LEGACY_PASSWORD_MAX_LENGTH, normalize_password, password_error


def _ensure_workspace_on_login(user_id: int, ensure_fn: Callable[[int], Any] = ensure_workspace) -> None:
    """登录阶段尽力准备用户工作区，工作区数据库异常时记录警告但不阻断登录恢复。"""
    try:
        ensure_fn(user_id)
    except (sqlite3.DatabaseError, ValueError) as exc:
        logging.getLogger(__name__).warning("用户 %s 登录后工作区初始化失败，待恢复: %s", user_id, exc)


def _throttle_key(email: str, client: str | None) -> str:
    raw = f"{email.strip().lower()}|{client or 'unknown'}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _email_hash(email: str) -> str:
    return hashlib.sha256(email.strip().lower().encode("utf-8")).hexdigest()


def _reset_throttle_key(client: str | None) -> str:
    return hashlib.sha256(f"reset|{client or 'unknown'}".encode("utf-8")).hexdigest()


def _check_throttle_key(key: str, *, message_prefix: str = "登录失败次数过多") -> None:
    now = int(time.time())
    with _connect_auth() as conn:
        record = conn.execute(
            "SELECT failure_count, window_expires_at, locked_until FROM auth_login_attempts WHERE throttle_key = ?",
            (key,),
        ).fetchone()
        if record and int(record["window_expires_at"]) <= now:
            conn.execute("DELETE FROM auth_login_attempts WHERE throttle_key = ?", (key,))
            record = None
    if record and int(record["locked_until"]) > now:
        wait = int(record["locked_until"]) - now
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"{message_prefix}，请在 {wait} 秒后重试",
            headers={"Retry-After": str(wait)},
        )


def _record_throttle_failure(key: str, email_hash: str = "") -> None:
    settings = get_settings()
    now = int(time.time())
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM auth_login_attempts WHERE window_expires_at <= ?", (now,))
        record = conn.execute(
            "SELECT failure_count, window_expires_at FROM auth_login_attempts WHERE throttle_key = ?",
            (key,),
        ).fetchone()
        count = int(record["failure_count"]) + 1 if record and int(record["window_expires_at"]) > now else 1
        expires_at = now + settings.login_lockout_seconds
        locked_until = expires_at if count >= settings.login_max_attempts else 0
        conn.execute(
            """
            INSERT INTO auth_login_attempts (
                throttle_key, email_hash, failure_count, window_expires_at, locked_until, updated_at
            ) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(throttle_key) DO UPDATE SET
                email_hash = excluded.email_hash,
                failure_count = excluded.failure_count,
                window_expires_at = excluded.window_expires_at,
                locked_until = excluded.locked_until,
                updated_at = CURRENT_TIMESTAMP
            """,
            (key, email_hash, count, expires_at, locked_until),
        )


def _clear_throttle_key(key: str) -> None:
    with _connect_auth() as conn:
        conn.execute("DELETE FROM auth_login_attempts WHERE throttle_key = ?", (key,))


def check_login_allowed(email: str, client: str | None = None) -> None:
    _check_throttle_key(_throttle_key(email, client))


def _record_login_failure(email: str, client: str | None) -> None:
    _record_throttle_failure(_throttle_key(email, client), _email_hash(email))


def _clear_login_failures(email: str, client: str | None) -> None:
    _clear_throttle_key(_throttle_key(email, client))


def clear_user_login_lock(email: str) -> int:
    """清除指定邮箱在所有来源 IP 下的登录失败锁定记录。"""
    with _connect_auth() as conn:
        return int(
            conn.execute(
                "DELETE FROM auth_login_attempts WHERE email_hash = ?",
                (_email_hash(email),),
            ).rowcount
        )


def revoke_all_user_sessions(user_id: int) -> int:
    """撤销指定用户的全部未过期活跃会话。"""
    now = int(time.time())
    with _connect_auth() as conn:
        return int(
            conn.execute(
                "UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?",
                (now, user_id, now),
            ).rowcount
        )


def auth_is_enabled() -> bool:
    return True


def _connect_auth():
    init_auth_db()
    return connect(auth_db_path())


_REGISTRATION_OPEN = True
_OTP_ONLY_PASSWORD_PREFIX = "otp-only$"


def _is_registration_open() -> bool:
    from . import platform_ops
    return _REGISTRATION_OPEN and platform_ops.is_registration_open()


def _otp_registration_allowed(conn: sqlite3.Connection) -> bool:
    # 只有密码注册或初始化能在空库中创建首个管理员。
    return _is_registration_open() and conn.execute("SELECT 1 FROM users LIMIT 1").fetchone() is not None


def public_auth_config() -> dict[str, Any]:
    """Return only the information a browser needs to decide whether to log in."""
    from . import platform_ops

    settings = get_settings()
    with _connect_auth() as conn:
        exists = conn.execute("SELECT 1 FROM users LIMIT 1").fetchone() is not None
    reg_open = _is_registration_open()
    turnstile_ready = bool(settings.turnstile_site_key and settings.turnstile_secret_key.get_secret_value())
    return {
        "enabled": True,
        "setup_required": not exists,
        "registration_open": reg_open,
        "qq_enabled": settings.qq_origin is not None,
        "deployment_mode": settings.deployment_mode,
        "invite_only": reg_open and platform_ops.is_registration_invite_only(),
        "turnstile_site_key": settings.turnstile_site_key if turnstile_ready else "",
    }


def _encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def _hash_password(password: str, salt: bytes | None = None) -> str:
    salt = salt or os.urandom(16)
    password_hash = hashlib.scrypt(normalize_password(password).encode("utf-8"), salt=salt, n=2**14, r=8, p=1)
    return f"scrypt-nfc-v1${_encode(salt)}${_encode(password_hash)}"


def _verify_password(password: str, stored: str) -> bool:
    password_enabled = not stored.startswith(_OTP_ONLY_PASSWORD_PREFIX)
    if not password_enabled:
        stored = _DUMMY_PASSWORD_HASH
    try:
        if stored.startswith("scrypt-nfc-v1$"):
            _, encoded_salt, expected = stored.split("$", 2)
            password = normalize_password(password)
        else:
            # Existing unversioned hashes used the exact input bytes.
            encoded_salt, expected = stored.split("$", 1)
        actual = _encode(hashlib.scrypt(password.encode("utf-8"), salt=_decode(encoded_salt), n=2**14, r=8, p=1))
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(actual.encode("utf-8"), expected.encode("utf-8")) and password_enabled


def _sign(payload: str, password_hash: str) -> str:
    return _encode(hmac.new(password_hash.encode("utf-8"), payload.encode("ascii"), hashlib.sha256).digest())


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _insert_session_in_tx(
    conn: sqlite3.Connection,
    user: dict[str, Any],
    *,
    now: int,
    ttl_seconds: int | None = None,
    expires_at: int | None = None,
    client: str | None = None,
    user_agent: str | None = None,
    persistent: bool = False,
    max_expires_at: int | None = None,
) -> str:
    if expires_at is None:
        expires_at = now + (ttl_seconds if ttl_seconds is not None else get_settings().auth_token_ttl_seconds)
    cap_expires_at = max_expires_at if max_expires_at is not None else expires_at
    payload = _encode(json.dumps({
        "id": user["id"], "email": user["email"], "exp": expires_at,
        "sid": secrets.token_urlsafe(24),
    }, separators=(",", ":")).encode("utf-8"))
    token = f"{payload}.{_sign(payload, user['password_hash'])}"
    conn.execute("DELETE FROM auth_sessions WHERE expires_at <= ?", (now,))
    conn.execute(
        """
        INSERT INTO auth_sessions (
            token_hash, user_id, expires_at, created_at, last_used_at,
            user_agent, ip_hint, persistent, max_expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            _token_hash(token), user["id"], expires_at, now, now,
            summarize_user_agent(user_agent), mask_ip_hint(client or ""), 1 if persistent else 0, cap_expires_at,
        ),
    )
    return token


def _issue_token(
    user: dict[str, Any],
    *,
    ttl_seconds: int | None = None,
    expires_at: int | None = None,
    client: str | None = None,
    user_agent: str | None = None,
    persistent: bool = False,
    max_expires_at: int | None = None,
) -> str:
    now = int(time.time())
    with _connect_auth() as conn:
        return _insert_session_in_tx(
            conn, user, now=now, ttl_seconds=ttl_seconds, expires_at=expires_at,
            client=client, user_agent=user_agent, persistent=persistent, max_expires_at=max_expires_at,
        )


def _validate_password(password: str, email: str = "") -> None:
    error = password_error(password, email)
    if error:
        raise HTTPException(status_code=422, detail=error)


# Match the form's email syntax without a DNS lookup; these are local accounts.
_EMAIL_PATTERN = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
QQ_ACCOUNT_SUFFIX = "@qq.tuantuan.invalid"


def _valid_account_email(email: str) -> bool:
    return len(email) <= 320 and not email.endswith(QQ_ACCOUNT_SUFFIX) and _EMAIL_PATTERN.fullmatch(email) is not None


# An unknown email still performs the same expensive password check.
_DUMMY_PASSWORD_HASH = _hash_password(secrets.token_urlsafe(32))


def _check_register_rate_limit(client: str | None) -> None:
    settings = get_settings()
    ip_hash = hashlib.sha256((client or "unknown").strip().encode("utf-8")).hexdigest()
    now = time.time()
    cutoff = now - 3600
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM auth_register_attempts WHERE attempted_at <= ?", (cutoff,))
        rows = conn.execute(
            "SELECT attempted_at FROM auth_register_attempts WHERE ip_hash = ? ORDER BY attempted_at ASC",
            (ip_hash,),
        ).fetchall()
        if len(rows) >= settings.register_rate_limit_per_hour:
            retry_after = max(1, int(rows[0]["attempted_at"] + 3600 - now))
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"注册操作过于频繁，请在 {retry_after} 秒后重试",
                headers={"Retry-After": str(retry_after)},
            )
        conn.execute(
            "INSERT INTO auth_register_attempts (ip_hash, attempted_at) VALUES (?, ?)",
            (ip_hash, now),
        )


def _verify_turnstile(token: str | None, client: str | None) -> None:
    settings = get_settings()
    secret = settings.turnstile_secret_key.get_secret_value()
    if not settings.turnstile_site_key or not secret:
        return
    cleaned = (token or "").strip()
    if not cleaned:
        raise HTTPException(status_code=422, detail="请完成人机验证")
    payload: dict[str, str] = {"secret": secret, "response": cleaned}
    if client and client != "unknown":
        payload["remoteip"] = client
    try:
        resp = httpx.post("https://challenges.cloudflare.com/turnstile/v0/siteverify", data=payload, timeout=6.0)
        resp.raise_for_status()
        body = resp.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(status_code=503, detail="人机验证服务暂不可用，请稍后重试") from None
    if not isinstance(body, dict) or body.get("success") is not True:
        raise HTTPException(status_code=422, detail="人机验证未通过，请重试")


_INVITE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"


def _invite_hash(code: str) -> str:
    normalized = re.sub(r"[\s-]+", "", code.strip().upper())
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def create_invite_code(*, note: str = "", max_uses: int = 1, expires_in_hours: int | None = None, actor_id: int | None = None) -> dict[str, Any]:
    """创建一条注册邀请码，仅保存哈希，明文只返回一次。"""
    raw = "".join(secrets.choice(_INVITE_ALPHABET) for _ in range(10))
    formatted = f"TT-{raw[:5]}-{raw[5:]}"
    code_hash = _invite_hash(formatted)
    preview = f"TT-{raw[:4]}***"
    expires_at = int(time.time()) + expires_in_hours * 3600 if expires_in_hours else None
    clean_note = note.strip()[:120]
    with _connect_auth() as conn:
        conn.execute(
            """
            INSERT INTO auth_invite_codes (code_hash, code_preview, note, max_uses, expires_at, created_by)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (code_hash, preview, clean_note, max_uses, expires_at, actor_id),
        )
    return {
        "code": formatted,
        "code_hash": code_hash,
        "code_preview": preview,
        "note": clean_note,
        "max_uses": max_uses,
        "used_count": 0,
        "expires_at": expires_at,
        "revoked_at": None,
    }


def list_invite_codes() -> list[dict[str, Any]]:
    with _connect_auth() as conn:
        rows = conn.execute(
            """
            SELECT code_hash, code_preview, note, max_uses, used_count, expires_at, created_at, revoked_at
            FROM auth_invite_codes
            ORDER BY created_at DESC, rowid DESC
            LIMIT 100
            """
        ).fetchall()
    return [dict(row) for row in rows]


def revoke_invite_code(code_hash: str) -> bool:
    now = int(time.time())
    with _connect_auth() as conn:
        return (
            conn.execute(
                "UPDATE auth_invite_codes SET revoked_at = ? WHERE code_hash = ? AND revoked_at IS NULL",
                (now, code_hash),
            ).rowcount
            == 1
        )


def consume_invite_code_in_tx(conn: sqlite3.Connection, code: str | None) -> None:
    """在事务内校验并原子扣减一次邀请码使用次数。"""
    cleaned = (code or "").strip()
    if not cleaned:
        raise HTTPException(status_code=422, detail="当前仅限受邀注册，请输入邀请码")
    code_hash = _invite_hash(cleaned)
    now = int(time.time())
    updated = conn.execute(
        """
        UPDATE auth_invite_codes
        SET used_count = used_count + 1
        WHERE code_hash = ?
          AND revoked_at IS NULL
          AND used_count < max_uses
          AND (expires_at IS NULL OR expires_at > ?)
        """,
        (code_hash, now),
    )
    if updated.rowcount != 1:
        raise HTTPException(status_code=422, detail="邀请码无效、已过期或已用完")


def authenticate(
    email: str, password: str, client: str | None = None, *, ttl_seconds: int | None = None,
    user_agent: str | None = None, persistent: bool = False, max_expires_at: int | None = None,
) -> str:
    """校验邮箱密码，按指定秒数或默认有效期签发会话令牌，失败时返回 HTTP 错误。"""
    normalized = email.strip().lower()
    if not normalized or len(normalized) > 320 or not 1 <= len(password) <= LEGACY_PASSWORD_MAX_LENGTH:
        raise HTTPException(status_code=422, detail="请输入邮箱和密码，密码不能超过 500 位")
    if normalized.endswith(QQ_ACCOUNT_SUFFIX):
        raise HTTPException(status_code=422, detail="请使用 QQ 登录，或输入你的登录邮箱")
    check_login_allowed(normalized, client)
    with _connect_auth() as conn:
        row = conn.execute(
            "SELECT id, email, password_hash, status FROM users WHERE email = ?", (normalized,),
        ).fetchone()
    verified = _verify_password(password, row["password_hash"] if row else _DUMMY_PASSWORD_HASH)
    if row is None or not verified:
        _record_login_failure(normalized, client)
        if row is None and get_settings().deployment_mode != "hosted":
            raise HTTPException(status_code=404, detail="该邮箱尚未注册")
        raise HTTPException(status_code=401, detail="密码不正确" if get_settings().deployment_mode != "hosted" else "邮箱或密码不正确")
    if row["status"] != "active":
        raise HTTPException(status_code=403, detail="该账号已被停用，请联系管理员")
    _clear_login_failures(normalized, client)
    _ensure_workspace_on_login(int(row["id"]))
    return _issue_token(
        dict(row), ttl_seconds=ttl_seconds, client=client, user_agent=user_agent,
        persistent=persistent, max_expires_at=max_expires_at,
    )


def request_email_otp_enrollment(
    user_id: int, client: str, *, password: str | None, ticket: str | None, token: str,
) -> None:
    """通过当前密码或本次密码登录的凭据授权发码，失败时保留当前会话。"""
    with _connect_auth() as conn:
        row = conn.execute("SELECT email, password_hash FROM users WHERE id = ?", (user_id,)).fetchone()
    if row is None or row["email"].endswith(QQ_ACCOUNT_SUFFIX):
        raise HTTPException(422, "此账号无法启用邮箱验证码登录")
    email = row["email"]
    session_hash = None
    if ticket is not None:
        session_hash = _token_hash(token)
        if not email_otp.valid_enrollment_ticket(ticket, user_id, email, session_hash):
            raise HTTPException(422, "开通凭据无效或已过期，请重新登录或使用当前密码")
    if password is not None:
        check_login_allowed(email, client)
        if not _verify_password(password, row["password_hash"]):
            _record_login_failure(email, client)
            raise HTTPException(422, "当前密码不正确")
        _clear_login_failures(email, client)
    if not email_otp.issue_email_otp(
        purpose="enable", ip=client, user_id=user_id, email=email,
        password_hash=row["password_hash"], session_hash=session_hash,
    ):
        raise HTTPException(429, "暂时无法发送验证码，请稍后再试")


def request_email_login_code(email: str, client: str) -> None:
    """发起邮箱验证码登录。所有申请均计入来源 IP 的发码频率。"""
    email_otp.issue_email_otp(purpose="login", ip=client, email=email)


def authenticate_email_code_with_meta(
    email: str, code: str, *, ttl_seconds: int | None = None, invite_code: str | None = None,
    client: str | None = None, user_agent: str | None = None, persistent: bool = False, max_expires_at: int | None = None,
) -> tuple[str, bool]:
    """验证邮箱后登录已有账户或创建普通账户，返回 (令牌, 是否本次新建账号)。"""
    user, created_new = email_otp.consume_email_login_code_with_flag(email, code, invite_code=invite_code)
    if user is None:
        raise HTTPException(401, "验证码无效或已过期，请检查后重试")
    if user["status"] != "active":
        raise HTTPException(status_code=403, detail="该账号已被停用，请联系管理员")
    _ensure_workspace_on_login(int(user["id"]))
    token = _issue_token(
        dict(user), ttl_seconds=ttl_seconds, client=client, user_agent=user_agent,
        persistent=persistent, max_expires_at=max_expires_at,
    )
    return token, created_new


def authenticate_email_code(
    email: str, code: str, *, ttl_seconds: int | None = None, invite_code: str | None = None,
    client: str | None = None, user_agent: str | None = None, persistent: bool = False, max_expires_at: int | None = None,
) -> str:
    """验证邮箱后登录已有账户或创建普通账户。无效验证码返回 HTTP 401。"""
    token, _ = authenticate_email_code_with_meta(
        email, code, ttl_seconds=ttl_seconds, invite_code=invite_code,
        client=client, user_agent=user_agent, persistent=persistent, max_expires_at=max_expires_at,
    )
    return token


def request_password_reset_code(email: str, client: str) -> None:
    """向已验证的活跃邮箱发送重置密码验证码，未验证或未注册邮箱静默跳过以防枚举。"""
    email_otp.issue_email_otp(purpose="reset_password", ip=client, email=email)


def reset_password_by_email_code(email: str, code: str, new_password: str, *, client: str | None = None) -> None:
    """通过已验证邮箱的验证码在单事务内重置登录密码，并撤销全部旧会话、清除登录锁定。"""
    normalized = email.strip().lower()
    if not _valid_account_email(normalized):
        raise HTTPException(status_code=422, detail="请输入有效的邮箱地址")
    _validate_password(new_password, normalized)
    throttle_key = _reset_throttle_key(client)
    _check_throttle_key(throttle_key, message_prefix="密码重置失败次数过多")
    password_hash = _hash_password(new_password)
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        user = email_otp.consume_password_reset_code_in_tx(conn, normalized, code)
        if user is not None:
            conn.execute("UPDATE users SET password_hash = ? WHERE id = ?", (password_hash, user["id"]))
            conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (user["id"],))
    if user is None:
        _record_throttle_failure(throttle_key)
        raise HTTPException(status_code=401, detail="验证码无效或已过期，请检查后重试")
    _clear_throttle_key(throttle_key)
    clear_user_login_lock(normalized)


def create_admin_password_reset_token(user_id: int, actor_id: int, ttl_seconds: int = 1800) -> dict[str, Any]:
    """为指定非纯 QQ 用户签发一次性密码重置口令，仅返回一次明文。"""
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        user = conn.execute("SELECT id, email FROM users WHERE id = ?", (user_id,)).fetchone()
        if user is None:
            raise HTTPException(status_code=404, detail="用户不存在")
        if str(user["email"]).endswith(QQ_ACCOUNT_SUFFIX):
            raise HTTPException(status_code=409, detail="纯 QQ 账号尚未绑定邮箱，无法使用密码重置口令")
        now = int(time.time())
        expires_at = now + ttl_seconds
        raw_token = secrets.token_urlsafe(24)
        conn.execute("DELETE FROM auth_password_reset_tokens WHERE user_id = ? AND used_at IS NULL", (user_id,))
        conn.execute(
            "INSERT INTO auth_password_reset_tokens (token_hash, user_id, created_by, expires_at) VALUES (?, ?, ?, ?)",
            (_token_hash(raw_token), user_id, actor_id, expires_at),
        )
    return {"token": raw_token, "expires_at": expires_at}


def reset_password_by_token(reset_token: str, new_password: str, *, client: str | None = None) -> None:
    """使用管理员签发的一次性重置口令重设密码，成功后撤销旧会话并清除锁定。"""
    cleaned = reset_token.strip()
    if not cleaned:
        raise HTTPException(status_code=422, detail="请输入重置口令")
    throttle_key = _reset_throttle_key(client)
    _check_throttle_key(throttle_key, message_prefix="密码重置失败次数过多")
    token_hash = _token_hash(cleaned)
    now = int(time.time())
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            """
            SELECT tokens.user_id, users.email, users.status
            FROM auth_password_reset_tokens AS tokens
            JOIN users ON users.id = tokens.user_id
            WHERE tokens.token_hash = ? AND tokens.used_at IS NULL AND tokens.expires_at > ?
            """,
            (token_hash, now),
        ).fetchone()
        if row is not None and row["status"] == "active":
            _validate_password(new_password, row["email"])
            password_hash = _hash_password(new_password)
            used = conn.execute(
                "UPDATE auth_password_reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL",
                (now, token_hash),
            )
            if used.rowcount == 1:
                conn.execute("UPDATE users SET password_hash = ? WHERE id = ?", (password_hash, row["user_id"]))
                conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (row["user_id"],))
            else:
                row = None
    if row is None:
        _record_throttle_failure(throttle_key)
        raise HTTPException(status_code=401, detail="重置口令无效或已过期，请联系管理员重新生成")
    if row["status"] != "active":
        raise HTTPException(status_code=403, detail="该账号已被停用，请联系管理员")
    _clear_throttle_key(throttle_key)
    clear_user_login_lock(str(row["email"]))


def register_user(
    email: str, password: str, *, initial_only: bool = False, ttl_seconds: int | None = None,
    client: str | None = None, user_agent: str | None = None, invite_code: str | None = None,
    turnstile_token: str | None = None, persistent: bool = False, max_expires_at: int | None = None,
) -> str:
    """创建邮箱账户并签发指定有效期的令牌，输入无效或账户冲突时返回 HTTP 错误。"""
    from . import platform_ops

    if not initial_only and not _is_registration_open():
        raise HTTPException(403, "暂未开放注册")
    normalized_email = email.strip().lower()
    if not _valid_account_email(normalized_email):
        raise HTTPException(status_code=422, detail="请输入有效的邮箱地址，长度不能超过 320 个字符")
    _validate_password(password, normalized_email)
    if not initial_only:
        _verify_turnstile(turnstile_token, client)
        _check_register_rate_limit(client)
    password_hash = _hash_password(password)
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if initial_only and conn.execute("SELECT 1 FROM users LIMIT 1").fetchone():
            raise HTTPException(status_code=409, detail="已完成首次设置，请登录或创建普通本地账户")
        if not initial_only and platform_ops.is_registration_invite_only():
            consume_invite_code_in_tx(conn, invite_code)
        try:
            cursor = conn.execute(
                "INSERT INTO users (email, password_hash, role) VALUES (?, ?, CASE WHEN EXISTS (SELECT 1 FROM users) THEN 'user' ELSE 'admin' END)",
                (normalized_email, password_hash),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(status_code=409, detail="该邮箱已注册，请直接登录") from exc
        user = conn.execute(
            "SELECT id, email, password_hash FROM users WHERE id = ?", (cursor.lastrowid,),
        ).fetchone()
    ensure_workspace(int(user["id"]))
    return _issue_token(
        dict(user), ttl_seconds=ttl_seconds, client=client, user_agent=user_agent,
        persistent=persistent, max_expires_at=max_expires_at,
    )


def create_initial_user(
    email: str, password: str, *, ttl_seconds: int | None = None,
    client: str | None = None, user_agent: str | None = None, persistent: bool = False, max_expires_at: int | None = None,
) -> str:
    """创建首个用户并签发会话令牌，已有账户时返回 HTTP 409。"""
    return register_user(
        email, password, initial_only=True, ttl_seconds=ttl_seconds,
        client=client, user_agent=user_agent, persistent=persistent, max_expires_at=max_expires_at,
    )


def current_user(authorization: str | None) -> dict[str, Any]:
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise HTTPException(status_code=401, detail="请先登录", headers={"WWW-Authenticate": "Bearer"})
    token = token.strip()
    try:
        if len(token) > 8192:
            raise ValueError("oversized token")
        payload, signature = token.split(".", 1)
        data = json.loads(_decode(payload))
        if (
            not isinstance(data, dict) or type(data.get("id")) is not int
            or data["id"] <= 0 or not isinstance(data.get("email"), str)
            or type(data.get("exp")) is not int or data["exp"] <= time.time()
            or ("sid" in data and (not isinstance(data["sid"], str) or not data["sid"]))
        ):
            raise ValueError("invalid payload")
        with _connect_auth() as conn:
            user = conn.execute(
                "SELECT id, email, password_hash, role, status FROM users WHERE id = ?", (data["id"],),
            ).fetchone()
            if user is None or data["email"].lower() != user["email"].lower():
                raise ValueError("unexpected user")
            if not hmac.compare_digest(signature.encode("utf-8"), _sign(payload, user["password_hash"]).encode("ascii")):
                raise ValueError("invalid signature")
            if user["status"] == "active":
                token_hash = _token_hash(token)
                # Old signed tokens remain usable until their original expiry. Register
                # them once so that logout can revoke them too, without storing secrets.
                if "sid" not in data:
                    conn.execute(
                        "INSERT OR IGNORE INTO auth_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
                        (token_hash, user["id"], data["exp"]),
                    )
                session = conn.execute(
                    "SELECT user_id, expires_at, revoked_at, last_used_at FROM auth_sessions WHERE token_hash = ?", (token_hash,),
                ).fetchone()
                if not session or session["user_id"] != user["id"] or session["revoked_at"] is not None or session["expires_at"] <= time.time():
                    raise ValueError("revoked or unknown session")
                now_ts = int(time.time())
                if now_ts - int(session["last_used_at"] or 0) >= 60:
                    conn.execute("UPDATE auth_sessions SET last_used_at = ? WHERE token_hash = ?", (now_ts, token_hash))
    except (ValueError, TypeError, UnicodeError, OverflowError, RecursionError):
        raise HTTPException(status_code=401, detail="登录状态已失效，请重新登录", headers={"WWW-Authenticate": "Bearer"}) from None
    if user["status"] != "active":
        raise HTTPException(
            status_code=403,
            detail="该账号已被停用，请联系管理员",
            headers={"X-Tuantuan-Account-Disabled": "1"},
        )
    return {"id": user["id"], "email": user["email"], "role": user["role"]}


def revoke_session(authorization: str | None, *, user: dict[str, Any] | None = None) -> None:
    resolved_user = user if user is not None else current_user(authorization)
    token = (authorization or "").partition(" ")[2].strip()
    with _connect_auth() as conn:
        conn.execute(
            "UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND user_id = ?",
            (int(time.time()), _token_hash(token), resolved_user["id"]),
        )


_AVATAR_MAX_BYTES = 2 * 1024 * 1024
_AVATAR_SIZE = 256
_AVATAR_MAX_PIXELS = 16_000_000
_ACCOUNT_COLUMNS = "id, email, display_name, avatar_relpath, role, password_hash"


def _safe_avatar_path(user_id: int, relpath: str) -> Path | None:
    if not relpath:
        return None
    root = (data_dir() / "avatars").resolve()
    path = (data_dir() / relpath).resolve()
    if not path.is_relative_to(root) or path.name != f"{user_id}.jpg":
        return None
    return path if path.is_file() else None


def _account_from_row(row: Any) -> dict[str, Any]:
    relpath = str(row["avatar_relpath"] or "")
    account = {
        "id": int(row["id"]),
        "email": str(row["email"]),
        "display_name": str(row["display_name"] or ""),
        "role": str(row["role"]),
        "has_avatar": _safe_avatar_path(int(row["id"]), relpath) is not None,
    }
    if get_settings().qq_origin or row["qq_only"] is not None:
        account.update(qq_enabled=get_settings().qq_origin is not None, qq_bound=row["qq_only"] is not None)
    if row["qq_only"]:
        account["qq_only"] = True
    if row["password_hash"].startswith(_OTP_ONLY_PASSWORD_PREFIX):
        account["password_enabled"] = False
    if row["email_verified"]:
        account["email_verified"] = True
    return account


def get_account(user_id: int) -> dict[str, Any]:
    with _connect_auth() as conn:
        row = conn.execute(
            f"""
            SELECT {_ACCOUNT_COLUMNS},
                   (SELECT qq_only FROM auth_qq_identities WHERE user_id = users.id) AS qq_only,
                   (SELECT 1 FROM auth_email_otp_enrollments WHERE user_id = users.id AND lower(email) = lower(users.email)) AS email_verified
            FROM users WHERE id = ?
            """,
            (user_id,),
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")
    return _account_from_row(row)


def update_account(user_id: int, display_name: str) -> dict[str, Any]:
    clean = display_name.strip()
    if len(clean) > 40:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="昵称不能超过 40 个字")
    with _connect_auth() as conn:
        cursor = conn.execute(
            "UPDATE users SET display_name = ? WHERE id = ?",
            (clean, user_id),
        )
        if cursor.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")
    return get_account(user_id)


def get_session_persistence(token: str) -> tuple[bool, int | None]:
    """读取当前会话是否支持滑动续期及最大到期时间上限。"""
    if not token:
        return False, None
    with _connect_auth() as conn:
        row = conn.execute(
            "SELECT persistent, max_expires_at FROM auth_sessions WHERE token_hash = ?",
            (_token_hash(token),),
        ).fetchone()
    if row is None:
        return False, None
    persistent = bool(row["persistent"])
    max_exp = int(row["max_expires_at"]) if row["max_expires_at"] else None
    return persistent, max_exp


def refresh_web_session(
    authorization: str | None, *, client: str | None = None, user_agent: str | None = None,
) -> tuple[str, dict[str, Any]] | None:
    """在单事务内对保持登录的 Web 会话执行滑动续期，并为旧会话保留 60 秒并发宽限期。"""
    user = current_user(authorization)
    token = (authorization or "").partition(" ")[2].strip()
    old_hash = _token_hash(token)
    now = int(time.time())
    settings = get_settings()
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        session = conn.execute(
            "SELECT persistent, max_expires_at, expires_at, revoked_at FROM auth_sessions WHERE token_hash = ? AND user_id = ?",
            (old_hash, user["id"]),
        ).fetchone()
        if session is None or session["revoked_at"] is not None or int(session["persistent"] or 0) != 1:
            return None
        max_exp = int(session["max_expires_at"] or session["expires_at"])
        if now >= max_exp:
            return None
        next_exp = min(now + settings.web_session_remember_ttl_seconds, max_exp)
        if next_exp <= int(session["expires_at"]):
            return None
        user_row = conn.execute(
            "SELECT id, email, password_hash FROM users WHERE id = ?", (user["id"],),
        ).fetchone()
        if user_row is None:
            return None
        # 保留最多 60 秒宽限期给同一浏览器其他标签页/飞行中并发请求，同时禁止旧令牌再次触发续期。
        grace_exp = min(int(session["expires_at"]), now + 60)
        conn.execute(
            "UPDATE auth_sessions SET expires_at = ?, persistent = 0 WHERE token_hash = ?",
            (grace_exp, old_hash),
        )
        new_token = _insert_session_in_tx(
            conn, dict(user_row), now=now, expires_at=next_exp,
            client=client, user_agent=user_agent, persistent=True, max_expires_at=max_exp,
        )
        conn.execute(
            "UPDATE auth_qq_flows SET session_hash = ? WHERE session_hash = ? AND expires_at > ?",
            (_token_hash(new_token), old_hash, now),
        )
    return new_token, get_account(int(user["id"]))


def list_user_sessions(user_id: int, current_token: str) -> list[dict[str, Any]]:
    """列出指定用户当前所有未过期的活跃设备会话。"""
    now = int(time.time())
    current_hash = _token_hash(current_token) if current_token else ""
    with _connect_auth() as conn:
        rows = conn.execute(
            """
            SELECT token_hash, created_at, last_used_at, expires_at, user_agent, ip_hint, persistent
            FROM auth_sessions
            WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
            ORDER BY last_used_at DESC, expires_at DESC
            """,
            (user_id, now),
        ).fetchall()
    return [
        {
            "id": str(row["token_hash"])[:16],
            "current": str(row["token_hash"]) == current_hash,
            "created_at": int(row["created_at"] or 0),
            "last_used_at": int(row["last_used_at"] or 0),
            "expires_at": int(row["expires_at"]),
            "user_agent": str(row["user_agent"] or ""),
            "ip_hint": str(row["ip_hint"] or ""),
            "persistent": bool(row["persistent"]),
        }
        for row in rows
    ]


def revoke_user_session(user_id: int, session_id: str, current_token: str) -> bool:
    """按 16 位短标识精确下线单台设备会话，不允许误撤当前正在使用的会话。"""
    cleaned = session_id.strip().lower()
    if not re.fullmatch(r"[0-9a-f]{16}", cleaned):
        raise HTTPException(status_code=422, detail="会话标识无效")
    current_hash = _token_hash(current_token) if current_token else ""
    if current_hash.startswith(cleaned):
        raise HTTPException(status_code=400, detail="无法在此下线当前设备，请直接退出登录")
    now = int(time.time())
    with _connect_auth() as conn:
        return (
            conn.execute(
                """
                UPDATE auth_sessions
                SET revoked_at = ?
                WHERE user_id = ? AND revoked_at IS NULL AND substr(token_hash, 1, 16) = ?
                """,
                (now, user_id, cleaned),
            ).rowcount
            == 1
        )


def revoke_other_sessions(user_id: int, current_token: str) -> int:
    """下线除当前设备外的其他所有未过期活跃会话。"""
    now = int(time.time())
    current_hash = _token_hash(current_token) if current_token else ""
    with _connect_auth() as conn:
        return int(
            conn.execute(
                """
                UPDATE auth_sessions
                SET revoked_at = ?
                WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? AND token_hash != ?
                """,
                (now, user_id, now, current_hash),
            ).rowcount
        )


def change_password(
    user_id: int, current_password: str, new_password: str, client: str | None = None, *, expires_at: int | None = None,
    user_agent: str | None = None, persistent: bool = False, max_expires_at: int | None = None,
) -> str:
    """更新账户密码、撤销旧会话并签发新令牌，可保留原会话的到期时间。"""
    if not 1 <= len(current_password) <= 500:
        raise HTTPException(status_code=422, detail="请输入当前密码")
    if normalize_password(current_password) == normalize_password(new_password):
        raise HTTPException(status_code=422, detail="新密码不能与当前密码相同")
    with _connect_auth() as conn:
        row = conn.execute(
            "SELECT id, email, password_hash FROM users WHERE id = ?", (user_id,),
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="账号不存在")
    _validate_password(new_password, row["email"])
    check_login_allowed(row["email"], client)
    if not _verify_password(current_password, row["password_hash"]):
        _record_login_failure(row["email"], client)
        # A credential error does not invalidate the authenticated session.
        raise HTTPException(status_code=422, detail="当前密码不正确")
    password_hash = _hash_password(new_password)
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        changed = conn.execute(
            "UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?",
            (password_hash, user_id, row["password_hash"]),
        )
        if changed.rowcount != 1:
            raise HTTPException(status_code=409, detail="密码已被更新，请重新登录后再试")
        conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (user_id,))
    _clear_login_failures(row["email"], client)
    return _issue_token(
        {"id": row["id"], "email": row["email"], "password_hash": password_hash},
        expires_at=expires_at, client=client, user_agent=user_agent,
        persistent=persistent, max_expires_at=max_expires_at,
    )


def _require_otp_account_reauth(
    conn: sqlite3.Connection,
    user_row: sqlite3.Row,
    current_token: str,
    verification_code: str | None,
) -> None:
    """无密码邮箱账号执行敏感变更时，要求 5 分钟内刚登录或通过原邮箱安全验证码确认。"""
    if not current_token or not email_otp.email_otp_available():
        return
    now = int(time.time())
    sess = conn.execute(
        "SELECT created_at FROM auth_sessions WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL",
        (_token_hash(current_token), user_row["id"]),
    ).fetchone()
    if sess is not None and int(sess["created_at"] or 0) > 0 and now - int(sess["created_at"]) <= 300:
        return
    if not verification_code:
        raise HTTPException(status_code=403, detail="为了账号安全，请先验证当前邮箱验证码")
    if not email_otp.consume_security_verify_code_in_tx(conn, user_row, verification_code):
        raise HTTPException(status_code=422, detail="安全验证码无效或已过期，请检查后重试")


def request_security_verify_code(user_id: int, client: str) -> None:
    """向当前已验证邮箱发送用于敏感设置确认的验证码。"""
    with _connect_auth() as conn:
        row = conn.execute("SELECT id, email, password_hash FROM users WHERE id = ?", (user_id,)).fetchone()
    if row is None or str(row["email"]).endswith(QQ_ACCOUNT_SUFFIX):
        raise HTTPException(status_code=422, detail="当前账号无法发送原邮箱安全验证码")
    if not email_otp.issue_email_otp(
        purpose="security_verify", ip=client, email=str(row["email"]),
        user_id=user_id, password_hash=str(row["password_hash"]),
    ):
        raise HTTPException(status_code=429, detail="暂时无法发送验证码，请稍后再试")


def set_initial_password(
    user_id: int, new_password: str, *, expires_at: int | None = None,
    client: str | None = None, user_agent: str | None = None, persistent: bool = False, max_expires_at: int | None = None,
    current_token: str = "", verification_code: str | None = None,
) -> str:
    """为纯邮箱验证码账号首次设置登录密码，撤销旧会话并签发新令牌。"""
    with _connect_auth() as conn:
        row = conn.execute("SELECT id, email, password_hash FROM users WHERE id = ?", (user_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="账号不存在")
    if str(row["email"]).endswith(QQ_ACCOUNT_SUFFIX):
        raise HTTPException(status_code=409, detail="请先绑定登录邮箱，再设置登录密码")
    if not str(row["password_hash"]).startswith(_OTP_ONLY_PASSWORD_PREFIX):
        raise HTTPException(status_code=409, detail="当前账号已设置密码，请使用修改密码")
    _validate_password(new_password, row["email"])
    password_hash = _hash_password(new_password)
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _require_otp_account_reauth(conn, row, current_token, verification_code)
        changed = conn.execute(
            "UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?",
            (password_hash, user_id, row["password_hash"]),
        )
        if changed.rowcount != 1:
            raise HTTPException(status_code=409, detail="账号状态已变更，请重试")
        conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (user_id,))
    return _issue_token(
        {"id": row["id"], "email": row["email"], "password_hash": password_hash},
        expires_at=expires_at, client=client, user_agent=user_agent,
        persistent=persistent, max_expires_at=max_expires_at,
    )


def request_email_bind_code(
    user_id: int, new_email: str, client: str, *, current_password: str | None = None,
    current_token: str = "", verification_code: str | None = None,
) -> None:
    """向新邮箱发送绑定/换绑验证码；先验证本人身份，hosted 模式防邮箱占用枚举。"""
    normalized = new_email.strip().lower()
    if not _valid_account_email(normalized):
        raise HTTPException(status_code=422, detail="请输入有效的邮箱地址，长度不能超过 320 个字符")
    with _connect_auth() as conn:
        row = conn.execute("SELECT id, email, password_hash, status FROM users WHERE id = ?", (user_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="账号不存在")
    if str(row["email"]).lower() == normalized:
        raise HTTPException(status_code=422, detail="新邮箱不能与当前登录邮箱相同")
    is_qq_only = str(row["email"]).endswith(QQ_ACCOUNT_SUFFIX)
    has_password = not is_qq_only and not str(row["password_hash"]).startswith(_OTP_ONLY_PASSWORD_PREFIX)
    if has_password:
        if not current_password or not 1 <= len(current_password) <= LEGACY_PASSWORD_MAX_LENGTH:
            raise HTTPException(status_code=422, detail="请输入当前密码以验证身份")
        check_login_allowed(row["email"], client)
        if not _verify_password(current_password, row["password_hash"]):
            _record_login_failure(row["email"], client)
            raise HTTPException(status_code=422, detail="当前密码不正确")
        _clear_login_failures(row["email"], client)
    elif not is_qq_only:
        with _connect_auth() as conn:
            conn.execute("BEGIN IMMEDIATE")
            _require_otp_account_reauth(conn, row, current_token, verification_code)

    with _connect_auth() as conn:
        taken = conn.execute("SELECT 1 FROM users WHERE email = ? AND id != ?", (normalized, user_id)).fetchone() is not None
    if taken:
        if get_settings().deployment_mode == "hosted":
            # 托管模式下消耗一次发信判定但不外发邮件也不泄露目标邮箱已注册。
            email_otp.issue_email_otp(
                purpose="bind_email", ip=client, email=normalized,
                user_id=user_id, password_hash=row["password_hash"],
            )
            return
        raise HTTPException(status_code=409, detail="该邮箱已被其他账号使用")
    if not email_otp.issue_email_otp(
        purpose="bind_email", ip=client, email=normalized,
        user_id=user_id, password_hash=row["password_hash"],
    ):
        raise HTTPException(status_code=429, detail="暂时无法发送验证码，请稍后再试")


def confirm_email_bind(
    user_id: int, new_email: str, code: str, *, expires_at: int | None = None,
    client: str | None = None, user_agent: str | None = None, persistent: bool = False, max_expires_at: int | None = None,
) -> str:
    """核验新邮箱验证码并完成绑定或换绑，撤销旧会话并签发新令牌。"""
    normalized = new_email.strip().lower()
    if not _valid_account_email(normalized):
        raise HTTPException(status_code=422, detail="请输入有效的邮箱地址")
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT id, email, password_hash, status FROM users WHERE id = ?", (user_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="账号不存在")
        if not email_otp.consume_bind_email_code(conn, row, normalized, code):
            raise HTTPException(status_code=422, detail="验证码无效或已过期，请检查后重试")
        if conn.execute("SELECT 1 FROM users WHERE email = ? AND id != ?", (normalized, user_id)).fetchone():
            raise HTTPException(status_code=409, detail="该邮箱已被其他账号使用")
        was_qq_only = str(row["email"]).endswith(QQ_ACCOUNT_SUFFIX)
        next_password_hash = (
            f"{_OTP_ONLY_PASSWORD_PREFIX}{secrets.token_urlsafe(32)}"
            if was_qq_only else str(row["password_hash"])
        )
        conn.execute(
            "UPDATE users SET email = ?, password_hash = ? WHERE id = ?",
            (normalized, next_password_hash, user_id),
        )
        if was_qq_only:
            conn.execute("UPDATE auth_qq_identities SET qq_only = 0 WHERE user_id = ?", (user_id,))
        conn.execute("INSERT OR REPLACE INTO auth_email_otp_enrollments (user_id, email) VALUES (?, ?)", (user_id, normalized))
        conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (user_id,))
    return _issue_token(
        {"id": int(row["id"]), "email": normalized, "password_hash": next_password_hash},
        expires_at=expires_at, client=client, user_agent=user_agent,
        persistent=persistent, max_expires_at=max_expires_at,
    )


def avatar_path(user_id: int) -> Path | None:
    with _connect_auth() as conn:
        row = conn.execute(
            "SELECT avatar_relpath FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
    if row is None or not row["avatar_relpath"]:
        return None
    return _safe_avatar_path(user_id, str(row["avatar_relpath"]))


def save_avatar(user_id: int, filename: str, content: bytes) -> dict[str, Any]:
    get_account(user_id)
    if not content:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="头像文件为空")
    if len(content) > _AVATAR_MAX_BYTES:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="头像不能超过 2MB")
    suffix = Path(filename).suffix.lower()
    if suffix not in {".png", ".jpg", ".jpeg", ".webp"}:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="头像仅支持 PNG、JPEG 或 WebP")
    try:
        from io import BytesIO
        from PIL import Image

        with Image.open(BytesIO(content)) as image:
            if image.format not in {"PNG", "JPEG", "WEBP"}:
                raise HTTPException(status_code=422, detail="头像仅支持 PNG、JPEG 或 WebP")
            if image.width * image.height > _AVATAR_MAX_PIXELS:
                raise HTTPException(status_code=422, detail="头像分辨率不能超过 1600 万像素")
            image = image.convert("RGB")
            width, height = image.size
            side = min(width, height)
            left = (width - side) // 2
            top = (height - side) // 2
            image = image.crop((left, top, left + side, top + side))
            image = image.resize((_AVATAR_SIZE, _AVATAR_SIZE))
            output = BytesIO()
            image.save(output, format="JPEG", quality=88)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="无法识别该图片文件") from exc
    relpath = f"avatars/{user_id}.jpg"
    destination = data_dir() / relpath
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(dir=destination.parent, suffix=".tmp", delete=False) as temporary:
            temporary_path = Path(temporary.name)
            temporary.write(output.getvalue())
        with _connect_auth() as conn:
            conn.execute("BEGIN IMMEDIATE")
            os.replace(temporary_path, destination)
            conn.execute("UPDATE users SET avatar_relpath = ? WHERE id = ?", (relpath, user_id))
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)
    return get_account(user_id)


def delete_avatar(user_id: int) -> dict[str, Any]:
    get_account(user_id)
    with _connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT avatar_relpath FROM users WHERE id = ?", (user_id,)).fetchone()
        previous = _safe_avatar_path(user_id, str(row["avatar_relpath"]))
        if previous is not None:
            previous.unlink(missing_ok=True)
        conn.execute("UPDATE users SET avatar_relpath = '' WHERE id = ?", (user_id,))
    return get_account(user_id)
