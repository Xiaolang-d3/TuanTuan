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

EmailOtpPurpose = Literal["enable", "login", "register"]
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
}


def _configured(settings: Settings) -> bool:
    return bool(
        settings.email_otp_enabled
        and len(settings.email_otp_secret.get_secret_value()) >= 32
        and settings.email_otp_daily_budget
        and settings.email_otp_total_budget
        and settings.email_otp_smtp_host
        and settings.email_otp_smtp_username
        and settings.email_otp_smtp_password.get_secret_value()
        and settings.email_otp_smtp_from_address
    )


def email_otp_available() -> bool:
    """返回是否已配置验证码服务与发信额度。"""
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
    *, purpose: Literal["enable", "login"], ip: str, email: str,
    user_id: int | None = None, password_hash: str | None = None, session_hash: str | None = None,
) -> bool:
    """原子预留发信额度并发送验证码。登录申请在事务内决定是登录还是注册。

    启用时调用方须传入已验证账户的密码哈希，使用登录凭据时另传会话摘要。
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

        user = conn.execute(
            """
            SELECT users.id, users.password_hash, enrollment.email AS enrolled_email
            FROM users LEFT JOIN auth_email_otp_enrollments AS enrollment ON enrollment.user_id = users.id
            WHERE users.email = ?
            """,
            (normalized,),
        ).fetchone()
        challenge_purpose: EmailOtpPurpose = purpose
        if user is None:
            if purpose != "login" or not auth._otp_registration_allowed(conn):
                return False
            challenge_purpose = "register"
        if user is not None:
            enrolled = user["enrolled_email"] == normalized
            if purpose == "login" and not enrolled:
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
        # DirectMail 的每日额度按北京时间统计。
        day_start = (now + 28_800) // 86_400 * 86_400 - 28_800
        sent_total, sent_today = conn.execute(
            "SELECT COUNT(*), COUNT(CASE WHEN reserved_at >= ? THEN 1 END) FROM auth_email_otp_sends",
            (day_start,),
        ).fetchone()
        if sent_total >= settings.email_otp_total_budget or sent_today >= settings.email_otp_daily_budget:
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


def consume_email_login_code(email: str, code: str) -> Row | None:
    """消费已验证账户的登录码，或在同一事务内消费注册码、建号并验证邮箱。"""
    settings = get_settings()
    normalized = email.strip().lower()
    if not _configured(settings) or not auth._valid_account_email(normalized):
        return None
    key = settings.email_otp_secret.get_secret_value().encode("utf-8")
    with auth._connect_auth() as conn:
        conn.execute("BEGIN IMMEDIATE")
        user = conn.execute(
            """
            SELECT users.id, users.email, users.password_hash, enrollment.email AS enrolled_email
            FROM users LEFT JOIN auth_email_otp_enrollments AS enrollment ON enrollment.user_id = users.id
            WHERE users.email = ?
            """,
            (normalized,),
        ).fetchone()
        # 只按事务内的账户状态查找对应的验证码。注册期间出现的账户无法使用注册码登录。
        if user is not None:
            if user["enrolled_email"] == normalized and _consume_challenge(conn, key, "login", normalized, code, user):
                return user
            return None
        if not auth._otp_registration_allowed(conn) or not _consume_challenge(conn, key, "register", normalized, code, None):
            return None
        # 会话签名仍需要每个账户独立的密钥，密码校验会拒绝这类密钥。
        user = conn.execute(
            """
            INSERT INTO users (email, password_hash, role) VALUES (?, ?, 'user')
            RETURNING id, email, password_hash
            """,
            (normalized, f"{auth._OTP_ONLY_PASSWORD_PREFIX}{secrets.token_urlsafe(32)}"),
        ).fetchone()
        conn.execute("INSERT INTO auth_email_otp_enrollments (user_id, email) VALUES (?, ?)", (user["id"], normalized))
        return user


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
