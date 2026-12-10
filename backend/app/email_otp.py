"""邮箱验证码、发送额度与账户启用状态。"""
from __future__ import annotations

import hmac
import json
import logging
import secrets
import smtplib
import ssl
from email.errors import MessageError
from email.headerregistry import Address
from email.message import EmailMessage
from email.utils import formatdate
from sqlite3 import Connection, Row
from time import time
from typing import Literal

from . import auth
from .config import Settings, get_settings

EmailOtpPurpose = Literal["enable", "login", "register", "reset_password", "bind_email", "security_verify"]
_now = time
_CODE_TTL = 300
_TICKET_TTL = 300
_MAX_WRONG_ATTEMPTS = 5
_SMTP_TIMEOUT = 10
_LOG = logging.getLogger(__name__)
_COPY = {
    "enable": (
        "确认启用团团邮箱验证码登录",
        "你正在为团团账号启用邮箱验证码登录。",
        "请在团团的开通提示或账号设置页输入这 6 位数字。",
        "如果你没有发起启用操作，可忽略这封邮件。",
    ),
    "login": (
        "你的团团登录验证码",
        "你正在使用邮箱验证码登录团团。",
        "请在团团登录页输入这 6 位数字。",
        "如果你没有发起登录，可忽略这封邮件。",
    ),
    "register": (
        "你的团团登录验证码",
        "你正在使用邮箱验证码创建团团账号。",
        "请在团团登录页输入这 6 位数字。",
        "如果你没有发起此操作，可忽略这封邮件。",
    ),
    "reset_password": (
        "重置你的团团登录密码",
        "你正在通过邮箱验证码重置团团账号的登录密码。",
        "请在团团重置密码页面输入这 6 位数字。",
        "如果你没有发起重置密码操作，请忽略此邮件并注意账号安全。",
    ),
    "bind_email": (
        "确认绑定团团登录邮箱",
        "你正在将此邮箱绑定为你的团团登录邮箱。",
        "请在团团「设置 → 账号」页面输入这 6 位数字。",
        "如果你没有发起邮箱绑定或更换操作，可忽略这封邮件。",
    ),
    "security_verify": (
        "确认你的团团账号操作",
        "你正在进行修改安全设置（设置密码或更换登录邮箱）的身份确认。",
        "请在团团「设置 → 账号」页面输入这 6 位数字。",
        "如果这不是你本人操作，请立即检查账号安全。",
    ),
}


def _configured(settings: Settings) -> bool:
    return bool(
        settings.email_otp_enabled
        and len(settings.email_otp_secret.get_secret_value()) >= 32
        and settings.email_otp_smtp_host
        and settings.email_otp_smtp_username
        and settings.email_otp_smtp_password.get_secret_value()
        and settings.email_otp_smtp_from_address
    )


def email_otp_available() -> bool:
    """返回是否已开启并配置验证码服务。"""
    return _configured(get_settings())


def is_email_otp_enabled(user_id: int, email: str) -> bool:
    """返回指定账户的当前邮箱是否已启用验证码登录。"""
    normalized = email.strip().lower()
    if not normalized or normalized.endswith(auth.QQ_ACCOUNT_SUFFIX):
        return False
    with auth._connect_auth() as conn:
        row = conn.execute(
            """
            SELECT users.email AS current_email, enrollment.email AS enrolled_email
            FROM users JOIN auth_email_otp_enrollments AS enrollment ON enrollment.user_id = users.id
            WHERE users.id = ?
            """,
            (user_id,),
        ).fetchone()
    return row is not None and row["current_email"].lower() == row["enrolled_email"] == normalized


def _mac(key: bytes, *parts: str) -> str:
    payload = json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hmac.digest(key, payload, "sha256").hex()


def create_enrollment_ticket(user_id: int, email: str, token: str) -> str | None:
    """为刚完成密码登录且尚未开通的真实邮箱签发短时会话凭据。"""
    settings = get_settings()
    if not _configured(settings) or not auth._valid_account_email(email):
        return None
    if is_email_otp_enabled(user_id, email):
        return None
    expires = str(int(_now()) + _TICKET_TTL)
    key = settings.email_otp_secret.get_secret_value().encode("utf-8")
    signature = _mac(key, "enrollment-ticket", str(user_id), email, auth._token_hash(token), expires)
    return f"{expires}.{signature}"


def valid_enrollment_ticket(ticket: str, user_id: int, email: str, session_hash: str) -> bool:
    """验证密码登录凭据的签名、有效期、账号、邮箱及会话绑定。"""
    expires, _, signature = ticket.partition(".")
    if not expires.isascii() or not expires.isdecimal() or int(expires) <= _now():
        return False
    key = get_settings().email_otp_secret.get_secret_value().encode("utf-8")
    expected = _mac(key, "enrollment-ticket", str(user_id), email, session_hash, expires)
    return hmac.compare_digest(signature.encode("utf-8"), expected.encode("ascii"))


def _active_session(conn: Connection, user_id: int, session_hash: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM auth_sessions WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > ?",
        (session_hash, user_id, time()),
    ).fetchone() is not None


def _challenge_mac(
    key: bytes, nonce: str, purpose: EmailOtpPurpose, user_id: int | None,
    email: str, password_hash: str, code: str, session_hash: str | None = None,
) -> str:
    fields = (nonce, purpose, str(user_id), email, password_hash, code)
    if session_hash is not None:
        return _mac(key, "session-challenge", *fields, session_hash)
    return _mac(key, "challenge", *fields)


def issue_email_otp(
    *, purpose: Literal["enable", "login", "reset_password", "bind_email", "security_verify"], ip: str, email: str,
    user_id: int | None = None, password_hash: str | None = None, session_hash: str | None = None,
) -> bool:
    """原子预留发信额度并发送验证码。登录申请在事务内决定是登录还是注册。

    启用、绑定邮箱或安全确认时调用方须传入已验证账户的 user_id 与密码哈希，使用登录凭据时另传会话摘要。
    """
    settings = get_settings()
    if not _configured(settings):
        return False
    key = settings.email_otp_secret.get_secret_value().encode("utf-8")
    ip_hash = _mac(key, "ip", ip)
    normalized = email.strip().lower()

    with auth._connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        now = _now()
        conn.execute("DELETE FROM auth_email_otp_ip_requests WHERE requested_at <= ?", (now - 60,))
        if conn.execute(
            "SELECT COUNT(*) FROM auth_email_otp_ip_requests WHERE ip_hash = ?", (ip_hash,),
        ).fetchone()[0] >= 10:
            return False
        conn.execute(
            "INSERT INTO auth_email_otp_ip_requests (ip_hash, requested_at) VALUES (?, ?)", (ip_hash, now),
        )
        if not auth._valid_account_email(normalized):
            return False

        challenge_purpose: EmailOtpPurpose = purpose
        if purpose == "bind_email":
            if user_id is None or password_hash is None:
                return False
            user = conn.execute(
                "SELECT id, email, password_hash, status FROM users WHERE id = ?",
                (user_id,),
            ).fetchone()
            if user is None or user["status"] != "active" or password_hash != user["password_hash"]:
                return False
            if str(user["email"]).lower() == normalized:
                return False
            if conn.execute("SELECT 1 FROM users WHERE email = ? AND id != ?", (normalized, user_id)).fetchone() is not None:
                return False
        else:
            user = conn.execute(
                """
                SELECT users.id, users.password_hash, users.status, enrollment.email AS enrolled_email
                FROM users LEFT JOIN auth_email_otp_enrollments AS enrollment ON enrollment.user_id = users.id
                WHERE users.email = ?
                """,
                (normalized,),
            ).fetchone()
            if user is None:
                if purpose != "login" or not auth._otp_registration_allowed(conn):
                    return False
                challenge_purpose = "register"
            else:
                enrolled = user["enrolled_email"] == normalized
                if purpose == "login" and not enrolled:
                    return False
                # 仅允许已验证邮箱自助重置密码，避免未验证邮箱注册的账号被邮箱持有人接管。
                if purpose == "reset_password" and (not enrolled or user["status"] != "active"):
                    return False
                if purpose == "security_verify" and (
                    not enrolled or user["status"] != "active"
                    or user_id != user["id"] or password_hash != user["password_hash"]
                ):
                    return False
                if purpose == "enable" and (
                    enrolled or user_id != user["id"] or password_hash != user["password_hash"]
                    or (session_hash is not None and not _active_session(conn, user["id"], session_hash))
                ):
                    return False

        email_hash = _mac(key, "email", normalized)
        email_usage = conn.execute(
            "SELECT COUNT(*), MAX(reserved_at) FROM auth_email_otp_sends WHERE email_hash = ? AND reserved_at > ?",
            (email_hash, now - 3600),
        ).fetchone()
        if email_usage[0] >= 5 or (email_usage[1] is not None and email_usage[1] > now - 60):
            return False
        # 同一邮箱的登录、注册和开通验证码共用每日额度，按北京时间零点重算。
        day_start = (now + 28_800) // 86_400 * 86_400 - 28_800
        sent_today = conn.execute(
            "SELECT COUNT(*) FROM auth_email_otp_sends WHERE email_hash = ? AND reserved_at >= ?",
            (email_hash, day_start),
        ).fetchone()[0]
        if sent_today >= 30:
            return False

        code = f"{secrets.randbelow(1_000_000):06d}"
        nonce = secrets.token_urlsafe(24)
        table = "auth_email_otp_registrations" if user is None else "auth_email_otp_challenges"
        conn.execute(f"DELETE FROM {table} WHERE expires_at <= ?", (now,))
        if user is None:
            code_mac = _challenge_mac(key, nonce, challenge_purpose, None, normalized, "", code)
            conn.execute(
                """
                INSERT OR REPLACE INTO auth_email_otp_registrations (email, nonce, code_mac, expires_at)
                VALUES (?, ?, ?, ?)
                """,
                (normalized, nonce, code_mac, now + _CODE_TTL),
            )
        if user is not None:
            code_mac = _challenge_mac(
                key, nonce, challenge_purpose, user["id"], normalized, user["password_hash"], code, session_hash,
            )
            conn.execute(
                """
                INSERT OR REPLACE INTO auth_email_otp_challenges
                    (user_id, purpose, email, nonce, code_mac, expires_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (user["id"], challenge_purpose, normalized, nonce, code_mac, now + _CODE_TTL),
            )
        conn.execute(
            "INSERT INTO auth_email_otp_sends (email_hash, reserved_at) VALUES (?, ?)", (email_hash, now),
        )

    # 先提交额度，再发送邮件。失败时只移除本次验证码，保留已经扣除的额度。
    try:
        _send_email(settings, purpose=challenge_purpose, email=normalized, code=code)
    except (OSError, MessageError, ValueError):
        _LOG.warning("邮箱验证码邮件发送失败")
        with auth._connect_auth() as conn:
            conn.execute(f"DELETE FROM {table} WHERE nonce = ?", (nonce,))
        return False
    with auth._connect_auth() as conn:
        return conn.execute(
            f"UPDATE {table} SET delivered = 1 WHERE nonce = ? AND expires_at > ?",
            (nonce, _now()),
        ).rowcount == 1


def _consume_challenge(
    conn: Connection, key: bytes, purpose: EmailOtpPurpose, email: str, code: str,
    user: Row | None, session_hash: str | None = None,
) -> bool:
    if user is None:
        table = "auth_email_otp_registrations"
        where, params = "email = ?", (email,)
    if user is not None:
        table = "auth_email_otp_challenges"
        where, params = "email = ? AND user_id = ? AND purpose = ?", (email, user["id"], purpose)
    row = conn.execute(
        f"""
        SELECT nonce, code_mac FROM {table}
        WHERE {where} AND delivered = 1 AND expires_at > ? AND wrong_attempts < ?
        """,
        (*params, _now(), _MAX_WRONG_ATTEMPTS),
    ).fetchone()
    if row is None:
        return False
    user_id, password_hash = (None, "") if user is None else (user["id"], user["password_hash"])
    mac_fields = (key, row["nonce"], purpose, user_id, email, password_hash, code)
    valid = hmac.compare_digest(row["code_mac"], _challenge_mac(*mac_fields))
    if not valid and session_hash is not None:
        valid = hmac.compare_digest(row["code_mac"], _challenge_mac(*mac_fields, session_hash))
    if not valid:
        conn.execute(f"UPDATE {table} SET wrong_attempts = wrong_attempts + 1 WHERE nonce = ?", (row["nonce"],))
        return False
    conn.execute(f"DELETE FROM {table} WHERE nonce = ?", (row["nonce"],))
    return True


def consume_email_login_code_with_flag(
    email: str, code: str, *, invite_code: str | None = None,
) -> tuple[Row | None, bool]:
    """消费已验证账户的登录码，或在同一事务内消费注册码并建号，同时返回是否新建账户。"""
    from . import platform_ops

    settings = get_settings()
    normalized = email.strip().lower()
    if not _configured(settings) or not auth._valid_account_email(normalized):
        return None, False
    key = settings.email_otp_secret.get_secret_value().encode("utf-8")
    with auth._connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        user = conn.execute(
            """
            SELECT users.id, users.email, users.password_hash, users.status, enrollment.email AS enrolled_email
            FROM users LEFT JOIN auth_email_otp_enrollments AS enrollment ON enrollment.user_id = users.id
            WHERE users.email = ?
            """,
            (normalized,),
        ).fetchone()
        # 只按事务内的账户状态查找对应的验证码。注册期间出现的账户无法使用注册码登录。
        if user is not None:
            if user["enrolled_email"] == normalized and _consume_challenge(conn, key, "login", normalized, code, user):
                return user, False
            return None, False
        if not auth._otp_registration_allowed(conn) or not _consume_challenge(conn, key, "register", normalized, code, None):
            return None, False
        if platform_ops.is_registration_invite_only():
            auth.consume_invite_code_in_tx(conn, invite_code)
        # 会话签名仍需要每个账户独立的密钥，密码校验会拒绝这类密钥。
        user = conn.execute(
            """
            INSERT INTO users (email, password_hash, role) VALUES (?, ?, 'user')
            RETURNING id, email, password_hash, status
            """,
            (normalized, f"{auth._OTP_ONLY_PASSWORD_PREFIX}{secrets.token_urlsafe(32)}"),
        ).fetchone()
        conn.execute("INSERT INTO auth_email_otp_enrollments (user_id, email) VALUES (?, ?)", (user["id"], normalized))
        return user, True


def consume_email_login_code(email: str, code: str, *, invite_code: str | None = None) -> Row | None:
    """消费已验证账户的登录码，或在同一事务内消费注册码、建号并验证邮箱。"""
    user, _ = consume_email_login_code_with_flag(email, code, invite_code=invite_code)
    return user


def consume_password_reset_code_in_tx(conn: Connection, email: str, code: str) -> Row | None:
    """在调用方事务内验证已绑定邮箱并消费重置密码验证码，校验失败返回 None。"""
    settings = get_settings()
    normalized = email.strip().lower()
    if not _configured(settings) or not auth._valid_account_email(normalized):
        return None
    key = settings.email_otp_secret.get_secret_value().encode("utf-8")
    user = conn.execute(
        """
        SELECT users.id, users.email, users.password_hash, users.status, enrollment.email AS enrolled_email
        FROM users LEFT JOIN auth_email_otp_enrollments AS enrollment ON enrollment.user_id = users.id
        WHERE users.email = ?
        """,
        (normalized,),
    ).fetchone()
    if user is None or user["status"] != "active" or user["enrolled_email"] != normalized:
        return None
    if not _consume_challenge(conn, key, "reset_password", normalized, code, user):
        return None
    return user


def consume_bind_email_code(conn: Connection, user: Row, new_email: str, code: str) -> bool:
    """在调用方事务内校验并消费绑定/更换邮箱验证码。"""
    settings = get_settings()
    normalized = new_email.strip().lower()
    if not _configured(settings) or not auth._valid_account_email(normalized):
        return False
    key = settings.email_otp_secret.get_secret_value().encode("utf-8")
    return _consume_challenge(conn, key, "bind_email", normalized, code, user)


def consume_security_verify_code_in_tx(conn: Connection, user: Row, code: str) -> bool:
    """在调用方事务内消费原邮箱安全身份确认码。"""
    settings = get_settings()
    normalized = str(user["email"]).strip().lower()
    if not _configured(settings) or not auth._valid_account_email(normalized):
        return False
    key = settings.email_otp_secret.get_secret_value().encode("utf-8")
    return _consume_challenge(conn, key, "security_verify", normalized, code, user)


def confirm_email_otp_enrollment(user_id: int, email: str, code: str, token: str) -> bool:
    """消费启用验证码并写入邮箱验证状态，登录凭据签发的验证码限本会话确认。"""
    settings = get_settings()
    normalized = email.strip().lower()
    key = settings.email_otp_secret.get_secret_value().encode("utf-8")
    session_hash = auth._token_hash(token)
    with auth._connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        user = conn.execute(
            "SELECT id, password_hash FROM users WHERE id = ? AND email = ?", (user_id, normalized),
        ).fetchone()
        if user is None or not _active_session(conn, user_id, session_hash):
            return False
        if not _consume_challenge(conn, key, "enable", normalized, code, user, session_hash):
            return False
        conn.execute("INSERT OR REPLACE INTO auth_email_otp_enrollments (user_id, email) VALUES (?, ?)", (user_id, normalized))
        return True


def _send_email(settings: Settings, *, purpose: EmailOtpPurpose, email: str, code: str) -> None:
    subject, opening, entry, ignore = _COPY[purpose]
    validity = "验证码将在 5 分钟后失效，仅可使用一次。"
    secrecy = "请勿向他人透露验证码。"
    message = EmailMessage()
    message["From"] = Address(display_name="团团", addr_spec=settings.email_otp_smtp_from_address)
    message["To"] = Address(addr_spec=email)
    message["Subject"] = subject
    message["Date"] = formatdate(usegmt=True)
    message.set_content(f"{opening}\n\n{code}\n\n{entry}\n{validity}\n{ignore}\n{secrecy}\n")
    message.add_alternative(
        f'<html lang="zh-CN"><body><p>{opening}</p>'
        f'<p style="font-size:32px;letter-spacing:0.2em"><strong>{code}</strong></p>'
        f'<p>{entry}</p><p>{validity}</p><p>{ignore}</p><p>{secrecy}</p></body></html>',
        subtype="html",
    )
    tls = ssl.create_default_context()
    host = settings.email_otp_smtp_host
    port = settings.email_otp_smtp_port
    connection = (
        smtplib.SMTP_SSL(host, port, timeout=_SMTP_TIMEOUT, context=tls)
        if settings.email_otp_smtp_security == "ssl"
        else smtplib.SMTP(host, port, timeout=_SMTP_TIMEOUT)
    )
    with connection as smtp:
        if settings.email_otp_smtp_security == "starttls":
            smtp.starttls(context=tls)
        smtp.login(settings.email_otp_smtp_username, settings.email_otp_smtp_password.get_secret_value())
        smtp.send_message(message)
