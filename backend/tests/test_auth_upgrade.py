from __future__ import annotations

import smtplib
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from app import auth, captcha, client_ip, db, email_otp, platform_ops, qq_auth, workspace
from app.config import get_settings
from app.main import app


PASSWORD = "a-long-test-password"
NEW_PASSWORD = "a-brand-new-strong-password"
WEB_PROBE = {"X-Tuantuan-Session": "cookie"}


@pytest.fixture(autouse=True)
def isolated_env(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "tuantuan.db")
    db.init_db()
    captcha.reset_captcha_store()
    get_settings.cache_clear()
    yield
    captcha.reset_captcha_store()
    get_settings.cache_clear()


def _request_email_login_otp(client: TestClient, email: str) -> None:
    challenge = client.get("/auth/captcha").raise_for_status().json()
    code = captcha._CHALLENGES[challenge["captcha_id"]][0]
    client.post(
        "/auth/email-otp/login/request",
        json={"email": email, "captcha_id": challenge["captcha_id"], "captcha_code": code},
    ).raise_for_status()


@pytest.fixture
def otp(monkeypatch):
    for key, value in {
        "ENABLED": "true",
        "SECRET": "test-only-email-otp-key-with-32-characters",
        "SMTP_HOST": "smtp.example.com",
        "SMTP_PORT": "465",
        "SMTP_SECURITY": "ssl",
        "SMTP_USERNAME": "sender@example.com",
        "SMTP_PASSWORD": "stub-password",
        "SMTP_FROM_ADDRESS": "sender@example.com",
    }.items():
        monkeypatch.setenv(f"TUANTUAN_EMAIL_OTP_{key}", value)
    get_settings.cache_clear()
    state = SimpleNamespace(now=1_800_000_000, mail=[], fail=False)

    def send(_settings, *, purpose, email, code):
        state.mail.append((purpose, email, code))
        if state.fail:
            raise smtplib.SMTPServerDisconnected("test failure")

    monkeypatch.setattr(email_otp, "_now", lambda: state.now)
    monkeypatch.setattr(email_otp, "_send_email", send)
    yield state
    get_settings.cache_clear()


def test_legacy_auth_db_migrates_sessions_and_otp_challenge_check(tmp_path, monkeypatch) -> None:
    data_dir = tmp_path / "legacy_upgrade"
    data_dir.mkdir()
    monkeypatch.setattr(db, "DB_PATH", data_dir / "tuantuan.db")
    auth_path = data_dir / "auth.db"
    with db.connect(auth_path) as conn:
        conn.executescript(
            """
            CREATE TABLE users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT NOT NULL UNIQUE COLLATE NOCASE,
                password_hash TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE auth_login_attempts (
                throttle_key TEXT PRIMARY KEY,
                failure_count INTEGER NOT NULL DEFAULT 0,
                window_expires_at INTEGER NOT NULL DEFAULT 0,
                locked_until INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE auth_sessions (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id),
                expires_at INTEGER NOT NULL,
                revoked_at INTEGER
            );
            CREATE TABLE auth_email_otp_challenges (
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                purpose TEXT NOT NULL CHECK (purpose IN ('enable', 'login')),
                email TEXT NOT NULL,
                nonce TEXT NOT NULL UNIQUE,
                code_mac TEXT NOT NULL,
                expires_at REAL NOT NULL,
                wrong_attempts INTEGER NOT NULL DEFAULT 0 CHECK (wrong_attempts BETWEEN 0 AND 5),
                delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
                PRIMARY KEY (user_id, purpose)
            );
            INSERT INTO users (id, email, password_hash) VALUES (1, 'legacy@example.com', 'hash');
            INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES ('tok1', 1, 9999999999);
            INSERT INTO auth_email_otp_challenges
                (user_id, purpose, email, nonce, code_mac, expires_at, wrong_attempts, delivered)
            VALUES (1, 'login', 'legacy@example.com', 'n1', 'm1', 9999999999, 0, 1);
            """
        )

    auth.init_auth_db()
    with db.connect(auth_path) as conn:
        session_cols = {row["name"] for row in conn.execute("PRAGMA table_info(auth_sessions)")}
        assert {"created_at", "last_used_at", "user_agent", "ip_hint", "persistent", "max_expires_at"} <= session_cols
        assert conn.execute("SELECT token_hash FROM auth_sessions").fetchone()["token_hash"] == "tok1"
        assert conn.execute("SELECT nonce FROM auth_email_otp_challenges").fetchone()["nonce"] == "n1"
        conn.execute(
            """
            INSERT INTO auth_email_otp_challenges
                (user_id, purpose, email, nonce, code_mac, expires_at, wrong_attempts, delivered)
            VALUES (1, 'reset_password', 'legacy@example.com', 'n2', 'm2', 9999999999, 0, 1),
                   (1, 'bind_email', 'new@example.com', 'n3', 'm3', 9999999999, 0, 1)
            """
        )


def test_resolve_client_ip_respects_trusted_proxies(monkeypatch) -> None:
    def make_req(peer: str, headers: dict[str, str]):
        return SimpleNamespace(client=SimpleNamespace(host=peer), headers=headers)

    monkeypatch.setenv("TUANTUAN_DEPLOYMENT_MODE", "hosted")
    monkeypatch.setenv("TUANTUAN_TRUSTED_PROXIES", "127.0.0.1,10.0.0.0/8")
    get_settings.cache_clear()

    trusted_req = make_req("127.0.0.1", {"X-Forwarded-For": "198.51.100.42, 10.0.0.5"})
    assert client_ip.resolve_client_ip(trusted_req) == "198.51.100.42"

    x_real_req = make_req("10.1.2.3", {"X-Real-IP": "203.0.113.9"})
    assert client_ip.resolve_client_ip(x_real_req) == "203.0.113.9"

    untrusted_req = make_req("198.51.100.77", {"X-Forwarded-For": "1.2.3.4", "X-Real-IP": "1.2.3.4"})
    assert client_ip.resolve_client_ip(untrusted_req) == "198.51.100.77"
    assert client_ip.mask_ip_hint("198.51.100.42") == "198.51.*.*"


def test_hosted_mode_hides_unregistered_email_enumeration(monkeypatch) -> None:
    client = TestClient(app)
    client.post("/auth/bootstrap", json={"email": "admin@example.com", "password": PASSWORD}).raise_for_status()

    local_resp = client.post("/auth/login", json={"email": "missing@example.com", "password": PASSWORD})
    assert local_resp.status_code == 404

    monkeypatch.setenv("TUANTUAN_DEPLOYMENT_MODE", "hosted")
    get_settings.cache_clear()
    assert client.get("/auth/config").json()["deployment_mode"] == "hosted"

    hosted_missing = client.post("/auth/login", json={"email": "missing@example.com", "password": PASSWORD})
    hosted_wrong_pw = client.post("/auth/login", json={"email": "admin@example.com", "password": "wrong-password"})
    assert hosted_missing.status_code == 401
    assert hosted_wrong_pw.status_code == 401
    assert hosted_missing.json()["detail"] == hosted_wrong_pw.json()["detail"] == "邮箱或密码不正确"


def test_register_rate_limit_and_turnstile(monkeypatch) -> None:
    monkeypatch.setenv("REGISTER_RATE_LIMIT_PER_HOUR", "2")
    monkeypatch.setenv("TUANTUAN_TURNSTILE_SITE_KEY", "site-key-123")
    monkeypatch.setenv("TUANTUAN_TURNSTILE_SECRET_KEY", "secret-key-123")
    get_settings.cache_clear()

    client = TestClient(app)
    assert client.get("/auth/config").json()["turnstile_site_key"] == "site-key-123"
    client.post("/auth/bootstrap", json={"email": "admin@example.com", "password": PASSWORD}).raise_for_status()

    missing_token = client.post("/auth/register", json={"email": "u1@example.com", "password": PASSWORD})
    assert missing_token.status_code == 422
    assert "人机验证" in missing_token.json()["detail"]

    monkeypatch.setattr(
        httpx,
        "post",
        lambda *_args, **_kwargs: SimpleNamespace(raise_for_status=lambda: None, json=lambda: {"success": False}),
    )
    bad_token = client.post("/auth/register", json={"email": "u1@example.com", "password": PASSWORD, "turnstile_token": "bad"})
    assert bad_token.status_code == 422

    monkeypatch.setattr(
        httpx,
        "post",
        lambda *_args, **_kwargs: SimpleNamespace(raise_for_status=lambda: None, json=lambda: {"success": True}),
    )
    assert client.post("/auth/register", json={"email": "u1@example.com", "password": PASSWORD, "turnstile_token": "ok"}).status_code == 200
    assert client.post("/auth/register", json={"email": "u2@example.com", "password": PASSWORD, "turnstile_token": "ok"}).status_code == 200

    limited = client.post("/auth/register", json={"email": "u3@example.com", "password": PASSWORD, "turnstile_token": "ok"})
    assert limited.status_code == 429
    assert int(limited.headers["retry-after"]) >= 1


def test_invite_only_registration_for_password_and_otp(otp) -> None:
    client = TestClient(app)
    admin_token = client.post("/auth/bootstrap", json={"email": "admin@example.com", "password": PASSWORD}).raise_for_status().json()["access_token"]
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    policy = client.put("/admin/policy", json={"registration_invite_only": True}, headers=admin_headers)
    assert policy.status_code == 200
    assert policy.json()["registration_invite_only"] is True
    assert client.get("/auth/config").json()["invite_only"] is True

    # 无邀请码拒绝密码注册
    assert client.post("/auth/register", json={"email": "u1@example.com", "password": PASSWORD}).status_code == 422

    # 创建可用 1 次的邀请码
    invite = client.post("/admin/invite-codes", json={"note": "内测", "max_uses": 1}, headers=admin_headers).raise_for_status().json()
    code_str = invite["code"]
    assert client.get("/admin/invite-codes", headers=admin_headers).json()["items"][0]["used_count"] == 0

    # OTP 注册缺邀请码不销毁验证码，补填正确邀请码后成功建号
    _request_email_login_otp(client, "otpuser@example.com")
    otp_code = otp.mail[-1][2]
    no_inv = client.post("/auth/email-otp/login/verify", json={"email": "otpuser@example.com", "code": otp_code})
    assert no_inv.status_code == 422
    with_inv = client.post("/auth/email-otp/login/verify", json={"email": "otpuser@example.com", "code": otp_code, "invite_code": code_str})
    assert with_inv.status_code == 200

    # 次数用完后不能再次使用
    assert client.post("/auth/register", json={"email": "u2@example.com", "password": PASSWORD, "invite_code": code_str}).status_code == 422

    # 管理员作废另一个邀请码
    invite2 = client.post("/admin/invite-codes", json={"note": "作废测", "max_uses": 5}, headers=admin_headers).raise_for_status().json()
    client.post(f"/admin/invite-codes/{invite2['code_hash']}/revoke", headers=admin_headers).raise_for_status()
    assert client.post("/auth/register", json={"email": "u2@example.com", "password": PASSWORD, "invite_code": invite2["code"]}).status_code == 422


def test_self_service_password_reset_and_admin_reset_token(otp) -> None:
    client = TestClient(app)
    admin_token = client.post("/auth/bootstrap", json={"email": "admin@example.com", "password": PASSWORD}).raise_for_status().json()["access_token"]
    admin_headers = {"Authorization": f"Bearer {admin_token}"}
    user_token = client.post("/auth/register", json={"email": "user@example.com", "password": PASSWORD}).raise_for_status().json()["access_token"]
    user_headers = {"Authorization": f"Bearer {user_token}"}
    user_id = client.get("/auth/me", headers=user_headers).json()["user"]["id"]
    client.post("/auth/register", json={"email": "unverified@example.com", "password": PASSWORD}).raise_for_status()

    # 未验证邮箱与未注册邮箱请求重置码也统一返回 ok=True 且不发邮件
    assert client.post("/auth/password-reset/request", json={"email": "nobody@example.com"}).json() == {"ok": True}
    assert client.post("/auth/password-reset/request", json={"email": "user@example.com"}).json() == {"ok": True}
    assert client.post("/auth/password-reset/request", json={"email": "unverified@example.com"}).json() == {"ok": True}
    assert len(otp.mail) == 0

    # 先为已注册邮箱开通邮箱验证码，使邮箱成为已验证邮箱
    client.post("/auth/email-otp/enable/request", json={"current_password": PASSWORD}, headers=user_headers).raise_for_status()
    assert otp.mail[-1][0] == "enable"
    client.post("/auth/email-otp/enable/confirm", json={"code": otp.mail[-1][2]}, headers=user_headers).raise_for_status()

    # 触发登录锁定
    for _ in range(get_settings().login_max_attempts):
        client.post("/auth/login", json={"email": "user@example.com", "password": "wrong-password"})
    assert client.post("/auth/login", json={"email": "user@example.com", "password": PASSWORD}).status_code == 429

    # 已验证邮箱请求重置码并重设密码（推进 61 秒越过同邮箱发送冷却）
    otp.now += 61
    assert client.post("/auth/password-reset/request", json={"email": "user@example.com"}).json() == {"ok": True}
    assert otp.mail[-1][0] == "reset_password"
    reset_code = otp.mail[-1][2]
    res = client.post("/auth/password-reset/confirm", json={"email": "user@example.com", "code": reset_code, "new_password": NEW_PASSWORD})
    assert res.status_code == 200

    # 旧会话被全部撤销，登录锁定已解除，可用新密码登录
    assert client.get("/auth/me", headers=user_headers).status_code == 401
    relogin = client.post("/auth/login", json={"email": "user@example.com", "password": NEW_PASSWORD})
    assert relogin.status_code == 200
    assert relogin.json()["user"]["email_verified"] is True

    # 管理员一次性重置口令
    issued = client.post(f"/admin/users/{user_id}/password-reset-token", headers=admin_headers).raise_for_status().json()
    reset_token = issued["token"]
    final_pw = "final-admin-reset-password"
    assert client.post("/auth/password-reset/token", json={"token": reset_token, "new_password": final_pw}).status_code == 200
    # 一次性口令不可重复使用
    assert client.post("/auth/password-reset/token", json={"token": reset_token, "new_password": PASSWORD}).status_code == 401
    assert client.post("/auth/login", json={"email": "user@example.com", "password": final_pw}).status_code == 200

    # 一次性重置口令接口受 IP 频率限制保护
    for _ in range(get_settings().login_max_attempts):
        client.post("/auth/password-reset/token", json={"token": "bad-reset-token", "new_password": final_pw})
    limited_reset = client.post("/auth/password-reset/token", json={"token": "bad-reset-token", "new_password": final_pw})
    assert limited_reset.status_code == 429


def test_account_type_conversions_and_qq_unbind(otp, monkeypatch) -> None:
    for key, value in {
        "QQ_APP_ID": "102938475",
        "QQ_APP_KEY": "qq-test-secret",
        "QQ_REDIRECT_URI": "https://tuantuan.example/api/auth/qq/callback",
    }.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    monkeypatch.setattr(qq_auth, "provider_subject", lambda _s, code: auth._token_hash(f"qq:{code}"))

    client = TestClient(app, base_url="https://tuantuan.example")
    client.post("/auth/bootstrap", json={"email": "admin@example.com", "password": PASSWORD}).raise_for_status()

    # 1. 纯 OTP 注册账号补设密码
    _request_email_login_otp(client, "otpfirst@example.com")
    otp_session = client.post("/auth/email-otp/login/verify", json={"email": "otpfirst@example.com", "code": otp.mail[-1][2]}).raise_for_status().json()
    assert otp_session["user"]["password_enabled"] is False
    otp_headers = {"Authorization": f"Bearer {otp_session['access_token']}"}
    set_pw = client.post("/auth/me/password/set", json={"new_password": PASSWORD}, headers=otp_headers).raise_for_status().json()
    assert "password_enabled" not in set_pw["user"]
    assert client.post("/auth/login", json={"email": "otpfirst@example.com", "password": PASSWORD}).status_code == 200

    # 2. 纯 QQ 账号绑定真实邮箱后升级，再解绑 QQ
    qq_client = TestClient(app, base_url="https://tuantuan.example")
    origin_headers = {"Origin": "https://tuantuan.example"}
    start = qq_client.post("/auth/qq/start", headers=origin_headers).raise_for_status().json()["authorization_url"]
    state = [p.split("=", 1)[1] for p in start.split("?", 1)[1].split("&") if p.startswith("state=")][0]
    qq_client.get(f"/api/auth/qq/callback?state={state}&code=openid-1", follow_redirects=False)
    conf = qq_client.post("/auth/qq/finish", headers=origin_headers).raise_for_status().json()["confirmation"]
    qq_created = qq_client.post("/auth/qq/finish", headers=origin_headers, json={"action": "create", "confirmation": conf}).raise_for_status().json()
    assert qq_created["user"]["qq_only"] is True
    qq_headers = {"Authorization": f"Bearer {qq_created['access_token']}"}

    # 未绑定邮箱或设置密码时禁止解绑 QQ
    assert qq_client.delete("/auth/qq/bind", headers=qq_headers).status_code == 409

    # 绑定真实邮箱
    qq_client.post("/auth/me/email/request", json={"email": "qqbound@example.com"}, headers=qq_headers).raise_for_status()
    assert otp.mail[-1][0] == "bind_email"
    bound = qq_client.post(
        "/auth/me/email/confirm",
        json={"email": "qqbound@example.com", "code": otp.mail[-1][2]},
        headers=qq_headers,
    ).raise_for_status().json()
    assert bound["user"]["email"] == "qqbound@example.com"
    assert bound["user"].get("qq_only") is None
    assert bound["user"]["email_verified"] is True
    new_headers = {"Authorization": f"Bearer {bound['access_token']}"}

    # 绑定后既可换绑前验证当前密码，也可直接解绑 QQ（保留了邮箱验证码登录方式）
    unbound = qq_client.delete("/auth/qq/bind", headers=new_headers).raise_for_status().json()
    assert unbound["user"]["qq_bound"] is False

    # 已有密码的账号换绑邮箱需提供当前密码
    assert client.post("/auth/me/email/request", json={"email": "other@example.com"}, headers={"Authorization": f"Bearer {set_pw['access_token']}"}).status_code == 422


def test_remember_me_sliding_refresh_and_device_sessions(monkeypatch) -> None:
    clock = [1_800_000_000]
    monkeypatch.setattr(auth.time, "time", lambda: clock[0])
    browser = TestClient(app, base_url="https://testserver")
    browser.post("/auth/bootstrap", json={"email": "owner@example.com", "password": PASSWORD}).raise_for_status()

    # 普通登录（24 小时且不续期）
    short_login = browser.post("/auth/login", json={"email": "owner@example.com", "password": PASSWORD}, headers=WEB_PROBE).raise_for_status().json()
    assert short_login["expires_at"] == clock[0] + 86_400
    clock[0] += 3_600
    non_refresh = browser.post("/auth/session/refresh", headers={"X-Tuantuan-Session": short_login["session_id"]}).raise_for_status().json()
    assert non_refresh["expires_at"] == short_login["expires_at"]

    short_me = browser.get("/auth/me", headers={"X-Tuantuan-Session": short_login["session_id"]})
    assert short_me.headers.get("x-tuantuan-session-persistent") is None

    # 勾选保持登录（14 天有效期 + 滑动续期不超过 30 天上限）
    ua_chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36"
    long_login = browser.post(
        "/auth/login",
        json={"email": "owner@example.com", "password": PASSWORD, "remember_me": True},
        headers={**WEB_PROBE, "User-Agent": ua_chrome},
    ).raise_for_status().json()
    initial_start = clock[0]
    assert long_login["expires_at"] == initial_start + 14 * 86_400

    # 另一台设备登录
    other_device = TestClient(app, base_url="https://testserver")
    other_login = other_device.post(
        "/auth/login",
        json={"email": "owner@example.com", "password": PASSWORD},
        headers={**WEB_PROBE, "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1.15"},
    ).raise_for_status().json()

    # 查看活跃设备并下线非当前设备（bootstrap + short_login + long_login + other_login 共 4 个）
    sess_headers = {"X-Tuantuan-Session": long_login["session_id"]}
    long_me = browser.get("/auth/me", headers=sess_headers)
    assert long_me.headers.get("x-tuantuan-session-persistent") == "1"
    sessions = browser.get("/auth/me/sessions", headers=sess_headers).raise_for_status().json()["items"]
    assert len(sessions) == 4
    current_row = next(item for item in sessions if item["current"])
    assert current_row["user_agent"] == "Chrome · Windows"
    assert current_row["persistent"] is True
    assert browser.delete(f"/auth/me/sessions/{current_row['id']}", headers=sess_headers).status_code == 400

    safari_row = next(item for item in sessions if "Safari" in item["user_agent"])
    assert browser.delete(f"/auth/me/sessions/{safari_row['id']}", headers=sess_headers).status_code == 200
    assert other_device.get("/auth/me", headers={"X-Tuantuan-Session": other_login["session_id"]}).status_code == 401

    # 推进 10 天后刷新持久会话，旧会话保留 60 秒并发宽限期，之后失效
    clock[0] = initial_start + 10 * 86_400
    in_flight = TestClient(app, base_url="https://testserver", cookies=dict(browser.cookies))
    refresh_resp = browser.post("/auth/session/refresh", headers=sess_headers)
    assert refresh_resp.headers.get("x-tuantuan-session-persistent") == "1"
    refreshed = refresh_resp.raise_for_status().json()
    assert refreshed["expires_at"] == clock[0] + 14 * 86_400
    assert refreshed["session_id"] != long_login["session_id"]

    clock[0] += 30
    grace_me = in_flight.get("/auth/me", headers=sess_headers)
    assert grace_me.status_code == 200
    assert grace_me.headers.get("x-tuantuan-session-persistent") is None
    clock[0] += 31
    assert in_flight.get("/auth/me", headers=sess_headers).status_code == 401

    clock[0] = initial_start + 20 * 86_400
    refreshed_capped = browser.post("/auth/session/refresh", headers={"X-Tuantuan-Session": refreshed["session_id"]}).raise_for_status().json()
    assert refreshed_capped["expires_at"] == initial_start + 30 * 86_400
    clock[0] += 61

    # 新登录另一台设备后一键下线其他设备
    extra_device = TestClient(app, base_url="https://testserver")
    extra_login = extra_device.post(
        "/auth/login",
        json={"email": "owner@example.com", "password": PASSWORD},
        headers=WEB_PROBE,
    ).raise_for_status().json()
    revoked_others = browser.post("/auth/me/sessions/revoke-others", headers={"X-Tuantuan-Session": refreshed_capped["session_id"]}).raise_for_status().json()
    assert revoked_others["revoked"] == 1
    assert extra_device.get("/auth/me", headers={"X-Tuantuan-Session": extra_login["session_id"]}).status_code == 401
    assert browser.get("/auth/me", headers={"X-Tuantuan-Session": refreshed_capped["session_id"]}).status_code == 200


def test_qq_create_enforces_registration_policy_and_invite_code(monkeypatch) -> None:
    for key, value in {
        "QQ_APP_ID": "102938475",
        "QQ_APP_KEY": "qq-test-secret",
        "QQ_REDIRECT_URI": "https://tuantuan.example/api/auth/qq/callback",
    }.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    monkeypatch.setattr(qq_auth, "provider_subject", lambda _s, code: auth._token_hash(f"qq:{code}"))

    client = TestClient(app, base_url="https://tuantuan.example")
    origin_headers = {"Origin": "https://tuantuan.example"}
    admin_token = client.post("/auth/bootstrap", json={"email": "admin@example.com", "password": PASSWORD}).raise_for_status().json()["access_token"]
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    # 关闭注册后，QQ 不允许创建新号，但仍允许绑定已有账号
    client.put("/admin/policy", json={"registration_open": False}, headers=admin_headers).raise_for_status()
    start1 = client.post("/auth/qq/start", headers=origin_headers).raise_for_status().json()["authorization_url"]
    state1 = [p.split("=", 1)[1] for p in start1.split("?", 1)[1].split("&") if p.startswith("state=")][0]
    client.get(f"/api/auth/qq/callback?state={state1}&code=qq-closed", follow_redirects=False)
    conf1 = client.post("/auth/qq/finish", headers=origin_headers).raise_for_status().json()["confirmation"]
    assert client.post("/auth/qq/finish", headers=origin_headers, json={"action": "create", "confirmation": conf1}).status_code == 403
    bound = client.post(
        "/auth/qq/finish",
        headers={**origin_headers, **admin_headers},
        json={"action": "bind", "confirmation": conf1},
    ).raise_for_status().json()
    assert bound["user"]["qq_bound"] is True

    # 开启邀请制注册后，QQ 创建新号也必须核销邀请码
    client.put("/admin/policy", json={"registration_open": True, "registration_invite_only": True}, headers=admin_headers).raise_for_status()
    invite = client.post("/admin/invite-codes", json={"note": "QQ测试", "max_uses": 1}, headers=admin_headers).raise_for_status().json()
    start2 = client.post("/auth/qq/start", headers=origin_headers).raise_for_status().json()["authorization_url"]
    state2 = [p.split("=", 1)[1] for p in start2.split("?", 1)[1].split("&") if p.startswith("state=")][0]
    client.get(f"/api/auth/qq/callback?state={state2}&code=qq-invite", follow_redirects=False)
    conf2 = client.post("/auth/qq/finish", headers=origin_headers).raise_for_status().json()["confirmation"]

    assert client.post("/auth/qq/finish", headers=origin_headers, json={"action": "create", "confirmation": conf2}).status_code == 422
    created = client.post(
        "/auth/qq/finish",
        headers=origin_headers,
        json={"action": "create", "confirmation": conf2, "invite_code": invite["code"]},
    ).raise_for_status().json()
    assert created["user"]["qq_only"] is True
    assert client.get("/admin/invite-codes", headers=admin_headers).json()["items"][0]["used_count"] == 1


def test_otp_account_reauth_and_hosted_bind_email_anti_enum(otp, monkeypatch) -> None:
    clock = [1_800_000_000]
    monkeypatch.setattr(auth.time, "time", lambda: clock[0])
    monkeypatch.setattr(email_otp, "_now", lambda: clock[0])

    client = TestClient(app)
    client.post("/auth/bootstrap", json={"email": "taken@example.com", "password": PASSWORD}).raise_for_status()

    # 首次 OTP 登录返回 account_created=True，再次登录不再返回
    _request_email_login_otp(client, "first@example.com")
    first = client.post("/auth/email-otp/login/verify", json={"email": "first@example.com", "code": otp.mail[-1][2]}).raise_for_status().json()
    assert first.get("account_created") is True

    clock[0] += 61
    _request_email_login_otp(client, "first@example.com")
    second = client.post("/auth/email-otp/login/verify", json={"email": "first@example.com", "code": otp.mail[-1][2]}).raise_for_status().json()
    assert "account_created" not in second
    headers = {"Authorization": f"Bearer {second['access_token']}"}

    # 超过 300 秒二次验证窗口后，敏感操作需先验证当前邮箱安全码
    clock[0] += 301
    blocked = client.post("/auth/me/password/set", json={"new_password": PASSWORD}, headers=headers)
    assert blocked.status_code == 403
    assert "当前邮箱验证码" in blocked.json()["detail"]

    client.post("/auth/me/security-code/request", headers=headers).raise_for_status()
    assert otp.mail[-1][0] == "security_verify"
    assert otp.mail[-1][1] == "first@example.com"
    sec_code = otp.mail[-1][2]
    assert client.post(
        "/auth/me/password/set",
        json={"new_password": PASSWORD, "verification_code": sec_code},
        headers=headers,
    ).status_code == 200

    # hosted 模式下换绑到已被占用邮箱返回 200 且不泄露、不发邮件
    monkeypatch.setenv("TUANTUAN_DEPLOYMENT_MODE", "hosted")
    get_settings.cache_clear()
    _request_email_login_otp(client, "mover@example.com")
    mover = client.post("/auth/email-otp/login/verify", json={"email": "mover@example.com", "code": otp.mail[-1][2]}).raise_for_status().json()
    mail_count_before = len(otp.mail)
    anti_enum = client.post(
        "/auth/me/email/request",
        json={"email": "taken@example.com"},
        headers={"Authorization": f"Bearer {mover['access_token']}"},
    )
    assert anti_enum.status_code == 200
    assert anti_enum.json() == {"ok": True}
    assert len(otp.mail) == mail_count_before


def test_turnstile_csp_cleanup_and_session_id_length(monkeypatch) -> None:
    client = TestClient(app)
    no_turnstile_csp = client.get("/health").headers["content-security-policy"]
    assert "challenges.cloudflare.com" not in no_turnstile_csp

    monkeypatch.setenv("TUANTUAN_TURNSTILE_SITE_KEY", "site-key")
    monkeypatch.setenv("TUANTUAN_TURNSTILE_SECRET_KEY", "secret-key")
    get_settings.cache_clear()
    with_turnstile_csp = client.get("/health").headers["content-security-policy"]
    assert "https://challenges.cloudflare.com" in with_turnstile_csp

    tok = client.post("/auth/bootstrap", json={"email": "owner@example.com", "password": PASSWORD}).raise_for_status().json()["access_token"]
    assert client.delete("/auth/me/sessions/short123", headers={"Authorization": f"Bearer {tok}"}).status_code == 422

    with db.connect(workspace.auth_db_path()) as conn:
        conn.execute(
            "INSERT INTO auth_password_reset_tokens (token_hash, user_id, created_by, expires_at) VALUES ('expired-hash', 1, 1, 1)"
        )
        conn.execute("INSERT INTO auth_register_attempts (ip_hash, attempted_at) VALUES ('ip-hash-1', 1)")
    platform_ops.run_storage_cleanup(prune_model_events=False, prune_expired_sessions=True)
    with db.connect(workspace.auth_db_path()) as conn:
        assert conn.execute("SELECT COUNT(*) FROM auth_password_reset_tokens").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM auth_register_attempts").fetchone()[0] == 0


def test_theme_init_script_is_public_and_not_blocked_by_login_middleware() -> None:
    from app import main as app_main

    assert "/theme-init.js" in app_main._PUBLIC_FRONTEND_FILES
    client = TestClient(app)
    response = client.get("/theme-init.js")
    assert response.status_code != 401


def test_video_worker_script_is_public_but_media_still_requires_login() -> None:
    client = TestClient(app)
    assert client.get("/works-video.js").status_code != 401
    assert client.get("/video-studio/tasks/example/file", headers={"Range": "bytes=0-3"}).status_code == 401


def test_disabled_user_request_returns_403_with_disabled_header_and_clears_cookie() -> None:
    browser = TestClient(app, base_url="https://testserver")
    admin = browser.post("/auth/bootstrap", json={"email": "admin@example.com", "password": PASSWORD}).raise_for_status().json()
    admin_headers = {"Authorization": f"Bearer {admin['access_token']}"}
    user_browser = TestClient(app, base_url="https://testserver")
    member = user_browser.post(
        "/auth/register",
        headers=WEB_PROBE,
        json={"email": "member@example.com", "password": PASSWORD},
    ).raise_for_status().json()
    browser.patch(
        f"/admin/users/{member['user']['id']}/status",
        headers=admin_headers,
        json={"status": "disabled"},
    ).raise_for_status()

    resp = user_browser.get("/auth/me", headers={"X-Tuantuan-Session": member["session_id"]})
    assert resp.status_code == 403
    assert resp.headers.get("x-tuantuan-account-disabled") == "1"
    assert any("Max-Age=0" in cookie for cookie in resp.headers.get_list("set-cookie"))


def test_refresh_web_session_does_not_rotate_once_at_max_expiry(monkeypatch) -> None:
    clock = [1_800_000_000]
    monkeypatch.setattr(auth.time, "time", lambda: clock[0])
    browser = TestClient(app, base_url="https://testserver")
    browser.post("/auth/bootstrap", json={"email": "owner@example.com", "password": PASSWORD}).raise_for_status()

    login = browser.post(
        "/auth/login",
        json={"email": "owner@example.com", "password": PASSWORD, "remember_me": True},
        headers=WEB_PROBE,
    ).raise_for_status().json()

    # 第 10 天续期至第 24 天，第 20 天续期至第 30 天上限
    clock[0] = 1_800_000_000 + 10 * 86_400
    first_refresh = browser.post(
        "/auth/session/refresh",
        headers={"X-Tuantuan-Session": login["session_id"]},
    ).raise_for_status().json()
    clock[0] = 1_800_000_000 + 20 * 86_400
    capped = browser.post(
        "/auth/session/refresh",
        headers={"X-Tuantuan-Session": first_refresh["session_id"]},
    ).raise_for_status().json()
    assert capped["expires_at"] == 1_800_000_000 + 30 * 86_400

    # 第 24 天再次刷新时已达 max_expires_at，不应继续轮换 Token 或重新签发 Cookie
    clock[0] = 1_800_000_000 + 24 * 86_400
    unchanged = browser.post(
        "/auth/session/refresh",
        headers={"X-Tuantuan-Session": capped["session_id"]},
    )
    assert unchanged.status_code == 200
    assert unchanged.json()["session_id"] == capped["session_id"]
    assert unchanged.headers.get_list("set-cookie") == []
