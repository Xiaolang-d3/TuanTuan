import smtplib
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app import auth, captcha, db, email_otp
from app.config import get_settings
from app.main import app


EMAIL = "owner@example.com"
PASSWORD = "a-long-test-password"
PREFIX = "/auth/email-otp"


@pytest.fixture
def otp(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "auth.db")
    settings = {
        "ENABLED": "true",
        "SECRET": "test-only-email-otp-key-with-32-characters",
        "SMTP_HOST": "smtp.example.com",
        "SMTP_PORT": "465",
        "SMTP_SECURITY": "ssl",
        "SMTP_USERNAME": "sender@example.com",
        "SMTP_PASSWORD": "stub-password",
        "SMTP_FROM_ADDRESS": "sender@example.com",
    }
    for key, value in settings.items():
        monkeypatch.setenv(f"TUANTUAN_EMAIL_OTP_{key}", value)
    get_settings.cache_clear()
    state = SimpleNamespace(now=1_800_000_000, mail=[], fail=False)

    def send(_settings, *, purpose, email, code):
        state.mail.append((purpose, email, code))
        if state.fail:
            raise smtplib.SMTPServerDisconnected("test failure")

    captcha.reset_captcha_store()
    monkeypatch.setattr(email_otp, "_now", lambda: state.now)
    monkeypatch.setattr(email_otp, "_send_email", send)
    yield state
    captcha.reset_captcha_store()
    get_settings.cache_clear()


def _register(client, email=EMAIL):
    result = client.post("/auth/register", json={"email": email, "password": PASSWORD}).raise_for_status().json()
    return {"Authorization": f"Bearer {result['access_token']}"}, result["user"]["id"]


def _enable(client, otp, headers):
    client.post(f"{PREFIX}/enable/request", json={"current_password": PASSWORD}, headers=headers).raise_for_status()
    code = otp.mail[-1][2]
    result = client.post(f"{PREFIX}/enable/confirm", json={"code": code}, headers=headers)
    assert result.raise_for_status().json() == {"enabled": True}
    otp.now += 61
    return code


def _request(client, email=EMAIL):
    challenge = client.get("/auth/captcha").raise_for_status().json()
    code = captcha._CHALLENGES[challenge["captcha_id"]][0]
    response = client.post(
        f"{PREFIX}/login/request",
        json={"email": email, "captcha_id": challenge["captcha_id"], "captcha_code": code},
    )
    assert response.headers["cache-control"] == "no-store"
    assert response.raise_for_status().json() == {"ok": True}


def _verify(client, code, *, email=EMAIL, headers=None):
    return client.post(f"{PREFIX}/login/verify", json={"email": email, "code": code}, headers=headers)


def test_email_otp_opt_in_and_cookie_session(otp):
    client = TestClient(app)
    assert client.get("/auth/config").json()["email_otp_available"] is True
    headers, user_id = _register(client)
    assert client.get(f"{PREFIX}/status").status_code == 401
    assert client.get(f"{PREFIX}/status", headers=headers).json() == {"available": True, "enabled": False}
    _request(client)
    assert otp.mail == []
    assert client.post(f"{PREFIX}/enable/request", json={"current_password": "wrong"}, headers=headers).status_code == 422
    assert otp.mail == []
    enable_code = _enable(client, otp, headers)
    assert otp.mail[-1][:2] == ("enable", EMAIL)
    assert _verify(client, enable_code).status_code == 401
    assert client.post(f"{PREFIX}/enable/confirm", json={"code": enable_code}, headers=headers).status_code == 422
    assert client.get(f"{PREFIX}/status", headers=headers).json()["enabled"] is True

    _request(client, " OWNER@EXAMPLE.COM ")
    assert otp.mail[-1][:2] == ("login", EMAIL)
    login_code = otp.mail[-1][2]
    assert client.post(f"{PREFIX}/enable/confirm", json={"code": login_code}, headers=headers).status_code == 422
    result = _verify(client, login_code, headers={"X-TuanTuan-Session": "cookie"})
    data = result.raise_for_status().json()
    assert data["user"]["id"] == user_id
    assert "access_token" not in data
    assert "HttpOnly" in result.headers["set-cookie"]
    assert client.get("/auth/me", headers={"X-TuanTuan-Session": data["session_id"]}).json()["user"]["id"] == user_id
    assert _verify(client, login_code).status_code == 401


def test_changing_password_invalidates_pending_enable_code(otp):
    client = TestClient(app)
    headers, _ = _register(client)
    client.post(f"{PREFIX}/enable/request", json={"current_password": PASSWORD}, headers=headers).raise_for_status()
    code = otp.mail[-1][2]
    changed = client.post(
        "/auth/me/password",
        headers=headers,
        json={"current_password": PASSWORD, "new_password": "a-different-test-passphrase"},
    ).raise_for_status().json()
    new_headers = {"Authorization": f"Bearer {changed['access_token']}"}
    assert client.post(f"{PREFIX}/enable/confirm", json={"code": code}, headers=new_headers).status_code == 422
    assert client.get(f"{PREFIX}/status", headers=new_headers).json()["enabled"] is False


def test_expired_and_exhausted_codes_cannot_log_in(otp):
    client = TestClient(app)
    headers, _ = _register(client)
    _enable(client, otp, headers)
    _request(client)
    expired_code = otp.mail[-1][2]
    otp.now += 301
    assert _verify(client, expired_code).status_code == 401
    _request(client)
    valid_code = otp.mail[-1][2]
    wrong_code = "000000" if valid_code != "000000" else "000001"
    for _ in range(5):
        assert _verify(client, wrong_code).status_code == 401
    assert _verify(client, valid_code).status_code == 401


def test_failed_code_is_invalid_and_legacy_global_limits_do_not_block_login(otp, monkeypatch):
    monkeypatch.setenv("TUANTUAN_EMAIL_OTP_TOTAL_BUDGET", "4")
    monkeypatch.setenv("TUANTUAN_EMAIL_OTP_DAILY_BUDGET", "2")
    client = TestClient(app)
    headers, _ = _register(client)
    _enable(client, otp, headers)
    otp.fail = True
    _request(client)
    failed_code = otp.mail[-1][2]
    assert _verify(client, failed_code).status_code == 401
    otp.now += 61
    otp.fail = False
    _request(client)
    assert _verify(client, otp.mail[-1][2]).status_code == 200
    otp.now += 61
    _request(client)
    assert len(otp.mail) == 4
    assert client.post("/auth/login", json={"email": EMAIL, "password": PASSWORD}).status_code == 200

    otp.now += 86_400
    _request(client)
    assert len(otp.mail) == 5
    assert _verify(client, otp.mail[-1][2]).status_code == 200


def test_daily_budget_is_per_email_and_resets_at_beijing_midnight(otp):
    client = TestClient(app)
    otp.now = (otp.now + 28_800) // 86_400 * 86_400 - 28_800
    day_start = otp.now
    headers, _ = _register(client)
    _enable(client, otp, headers)

    otp.now += 721
    otp.fail = True
    _request(client)
    otp.fail = False
    for _ in range(28):
        otp.now += 721
        _request(client)
    assert len(otp.mail) == 30

    otp.now = day_start + 86_399
    _request(client, " OWNER@EXAMPLE.COM ")
    assert len(otp.mail) == 30
    _request(client, "other@example.com")
    assert otp.mail[-1][:2] == ("register", "other@example.com")
    assert len(otp.mail) == 31

    otp.now += 1
    _request(client)
    assert len(otp.mail) == 32
    assert _verify(client, otp.mail[-1][2]).status_code == 200


def test_disabled_configuration_preserves_password_login(otp, monkeypatch):
    monkeypatch.setenv("TUANTUAN_EMAIL_OTP_ENABLED", "false")
    get_settings.cache_clear()
    client = TestClient(app)
    headers, _ = _register(client)
    assert client.get("/auth/config").json()["email_otp_available"] is False
    assert client.get(f"{PREFIX}/status", headers=headers).json() == {"available": False, "enabled": False}
    assert client.post(f"{PREFIX}/login/request", json={"email": EMAIL}).status_code == 503
    result = client.post("/auth/login", json={"email": EMAIL, "password": PASSWORD}).raise_for_status().json()
    assert "email_otp_enrollment_ticket" not in result
    assert otp.mail == []


def test_ip_budget_counts_requests_for_ineligible_accounts(otp):
    client = TestClient(app)
    headers, _ = _register(client)
    _register(client, "unverified@example.com")
    _enable(client, otp, headers)
    for _ in range(10):
        _request(client, "unverified@example.com")
    _request(client)
    assert len(otp.mail) == 1
    otp.now += 61
    _request(client)
    assert len(otp.mail) == 2


def test_cooldown_and_hourly_limit_share_quota_across_purposes(otp):
    client = TestClient(app)
    headers, _ = _register(client)
    _enable(client, otp, headers)
    otp.now -= 61
    _request(client)
    assert len(otp.mail) == 1
    for _ in range(4):
        otp.now += 61
        _request(client)
    assert len(otp.mail) == 5
    otp.now += 61
    _request(client)
    assert len(otp.mail) == 5
    otp.now += 3_600
    _request(client)
    assert len(otp.mail) == 6


def test_concurrent_sends_and_verification_are_atomic(otp):
    client = TestClient(app)
    headers, _ = _register(client)
    _enable(client, otp, headers)
    otp.now += 61

    def send(address):
        return email_otp.issue_email_otp(purpose="login", ip="192.0.2.1", email=address)

    with ThreadPoolExecutor(max_workers=2) as executor:
        assert sorted(executor.map(send, [EMAIL, EMAIL])) == [False, True]
    assert len(otp.mail) == 2
    _, address, code = otp.mail[-1]

    def consume():
        return _verify(client, code, email=address).status_code

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = [executor.submit(consume), executor.submit(consume)]
        assert sorted(future.result() for future in results) == [200, 401]


@pytest.mark.parametrize("web", [False, True])
def test_new_address_creates_verified_ordinary_account_and_session(otp, web):
    client = TestClient(app)
    address = "new@example.com"
    _request(client, address)
    assert not otp.mail
    assert client.get("/auth/config").json()["setup_required"] is True
    admin = client.post("/auth/bootstrap", json={"email": EMAIL, "password": PASSWORD}).raise_for_status().json()
    assert admin["user"]["role"] == "admin"
    assert "password_enabled" not in admin["user"]
    assert "email_otp_enrollment_ticket" not in admin

    _request(client, " NEW@EXAMPLE.COM ")
    purpose, delivered_address, code = otp.mail[-1]
    assert (purpose, delivered_address) == ("register", address)
    assert _verify(client, code, email="other@example.com").status_code == 401
    request_headers = {"X-TuanTuan-Session": "cookie"} if web else None
    result = _verify(client, code, email=address, headers=request_headers).raise_for_status()
    data = result.json()
    assert data["user"]["email"] == address
    assert data["user"]["role"] == "user"
    assert data["user"]["password_enabled"] is False
    assert "email_otp_enrollment_ticket" not in data
    if web:
        assert "access_token" not in data
        assert "HttpOnly" in result.headers["set-cookie"]
    session = {"X-TuanTuan-Session": data["session_id"]} if web else {"Authorization": f"Bearer {data['access_token']}"}
    assert client.get("/auth/me", headers=session).raise_for_status().json()["user"] == data["user"]
    assert client.get(f"{PREFIX}/status", headers=session).json() == {"available": True, "enabled": True}
    assert client.post("/auth/login", json={"email": address, "password": PASSWORD}).status_code == 401
    assert _verify(client, code, email=address).status_code == 401

    otp.now += 61
    _request(client, address)
    purpose, _, code = otp.mail[-1]
    assert purpose == "login"
    assert _verify(client, code, email=address).raise_for_status().json()["user"] == data["user"]


def test_otp_cannot_create_account_when_registration_closed_or_qq_address(otp, monkeypatch):
    client = TestClient(app)
    _register(client)
    _request(client, f"placeholder{auth.QQ_ACCOUNT_SUFFIX}")
    _request(client, "invalid-email")
    assert not otp.mail
    address = "new@example.com"
    _request(client, address)
    code = otp.mail[-1][2]
    monkeypatch.setattr(auth, "_REGISTRATION_OPEN", False)
    assert client.get("/auth/config").json()["registration_open"] is False
    assert _verify(client, code, email=address).status_code == 401
    _request(client, "blocked@example.com")
    assert len(otp.mail) == 1
    assert client.post("/auth/register", json={"email": address, "password": PASSWORD}).status_code == 403


def test_password_registration_during_otp_send_cannot_authorize_new_account(otp, monkeypatch):
    client = TestClient(app)
    _register(client)
    address = "race@example.com"
    send_started, send_finished = Event(), Event()
    send = email_otp._send_email

    def hold_send(settings, **kwargs):
        send(settings, **kwargs)
        if kwargs["purpose"] == "register":
            send_started.set()
            assert send_finished.wait(5)

    monkeypatch.setattr(email_otp, "_send_email", hold_send)
    with ThreadPoolExecutor(max_workers=1) as executor:
        pending = executor.submit(_request, client, address)
        try:
            assert send_started.wait(5)
            password_session, user_id = _register(client, address)
        finally:
            send_finished.set()
        pending.result()
    registration_code = otp.mail[-1][2]
    assert _verify(client, registration_code, email=address).status_code == 401
    assert client.get(f"{PREFIX}/status", headers=password_session).json()["enabled"] is False
    otp.now += 61
    _enable(client, otp, password_session)
    assert _verify(client, registration_code, email=address).status_code == 401
    assert client.get("/auth/me", headers=password_session).json()["user"]["id"] == user_id


def test_concurrent_registration_verifies_once_and_enrolls_atomically(otp):
    client = TestClient(app)
    _register(client)
    address = "concurrent@example.com"
    _request(client, address)
    code = otp.mail[-1][2]
    start = Barrier(2)

    def verify():
        start.wait(timeout=5)
        return _verify(client, code, email=address).status_code

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = [executor.submit(verify), executor.submit(verify)]
        assert sorted(future.result() for future in results) == [200, 401]
    with auth._connect_auth() as conn:
        user = conn.execute(
            """
            SELECT users.role, enrollment.email AS enrolled_email FROM users
            JOIN auth_email_otp_enrollments AS enrollment ON enrollment.user_id = users.id
            WHERE users.email = ?
            """,
            (address,),
        ).fetchone()
        assert tuple(user) == ("user", address)
        assert conn.execute("SELECT 1 FROM auth_email_otp_registrations WHERE email = ?", (address,)).fetchone() is None


def test_failed_enrollment_rolls_back_new_account_and_code_consumption(otp):
    client = TestClient(app)
    _register(client)
    address = "rollback@example.com"
    _request(client, address)
    code = otp.mail[-1][2]
    with auth._connect_auth() as conn:
        conn.execute(
            """
            CREATE TRIGGER block_enrollment BEFORE INSERT ON auth_email_otp_enrollments
            BEGIN SELECT RAISE(ABORT, 'blocked enrollment'); END
            """,
        )
    with pytest.raises(sqlite3.IntegrityError, match="blocked enrollment"):
        email_otp.consume_email_login_code(address, code)
    with auth._connect_auth() as conn:
        assert conn.execute("SELECT 1 FROM users WHERE email = ?", (address,)).fetchone() is None
        conn.execute("DROP TRIGGER block_enrollment")
    assert _verify(client, code, email=address).raise_for_status().json()["user"]["email"] == address


@pytest.mark.parametrize("web", [False, True])
def test_password_login_ticket_bound_to_exact_session_and_confirmation(otp, web):
    client = TestClient(app)
    second_client = TestClient(app)
    registration, user_id = _register(client)
    request_headers = {"X-TuanTuan-Session": "cookie"} if web else None
    credentials = {"email": EMAIL, "password": PASSWORD}
    first = client.post("/auth/login", json=credentials, headers=request_headers).raise_for_status().json()
    second = second_client.post("/auth/login", json=credentials, headers=request_headers).raise_for_status().json()
    assert first["user"]["id"] == second["user"]["id"] == user_id
    ticket = first["email_otp_enrollment_ticket"]

    def session(data):
        return {"X-TuanTuan-Session": data["session_id"]} if web else {"Authorization": f"Bearer {data['access_token']}"}

    first_session, second_session = session(first), session(second)
    assert "email_otp_enrollment_ticket" not in client.get("/auth/me", headers=first_session).json()
    assert "email_otp_enrollment_ticket" not in client.get("/auth/me", headers=registration).json()
    for body in ({}, {"enrollment_ticket": ticket, "current_password": PASSWORD}, {"enrollment_ticket": "invalid"},
                 {"enrollment_ticket": ticket[:-1] + ("0" if ticket[-1] != "0" else "1")}):
        assert client.post(f"{PREFIX}/enable/request", json=body, headers=first_session).status_code == 422
    payload = {"enrollment_ticket": ticket}
    assert second_client.post(f"{PREFIX}/enable/request", json=payload, headers=second_session).status_code == 422
    assert client.post(f"{PREFIX}/enable/request", json=payload, headers=registration).status_code == 422
    assert client.post(f"{PREFIX}/enable/request", json=payload).status_code == 401
    assert otp.mail == []

    assert client.post(f"{PREFIX}/enable/request", json=payload, headers=first_session).raise_for_status().json() == {"ok": True}
    code = otp.mail[-1][2]
    assert second_client.post(f"{PREFIX}/enable/confirm", json={"code": code}, headers=second_session).status_code == 422
    assert client.get(f"{PREFIX}/status", headers=first_session).json()["enabled"] is False
    assert client.post(f"{PREFIX}/enable/confirm", json={"code": code}, headers=first_session).raise_for_status().json() == {"enabled": True}
    assert "email_otp_enrollment_ticket" not in client.post("/auth/login", json=credentials).raise_for_status().json()


def test_expired_or_revoked_ticket_cannot_request_enrollment(otp):
    client = TestClient(app)
    _register(client)
    credentials = {"email": EMAIL, "password": PASSWORD}
    login = client.post("/auth/login", json=credentials).raise_for_status().json()
    headers = {"Authorization": f"Bearer {login['access_token']}"}
    payload = {"enrollment_ticket": login["email_otp_enrollment_ticket"]}
    otp.now += 301
    assert client.post(f"{PREFIX}/enable/request", json=payload, headers=headers).status_code == 422
    login = client.post("/auth/login", json=credentials).raise_for_status().json()
    headers = {"Authorization": f"Bearer {login['access_token']}"}
    payload = {"enrollment_ticket": login["email_otp_enrollment_ticket"]}
    assert client.post("/auth/logout", headers=headers).status_code == 204
    assert client.post(f"{PREFIX}/enable/request", json=payload, headers=headers).status_code == 401
    assert not otp.mail
