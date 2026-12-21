from __future__ import annotations

import base64
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app import captcha, db, email_otp
from app.config import get_settings
from app.main import app


@pytest.fixture
def otp_env(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "captcha.db")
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
    db.init_db()
    captcha.reset_captcha_store()
    state = SimpleNamespace(mail=[])
    monkeypatch.setattr(email_otp, "_send_email", lambda _settings, *, purpose, email, code: state.mail.append((purpose, email, code)))
    yield state
    captcha.reset_captcha_store()
    get_settings.cache_clear()


def test_captcha_endpoint_and_auth_config(otp_env, monkeypatch) -> None:
    client = TestClient(app)
    assert client.get("/auth/config").json()["email_otp_captcha_required"] is True

    response = client.get("/auth/captcha")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    payload = response.json()
    assert payload["captcha_id"]
    assert payload["expires_in"] == captcha.CAPTCHA_TTL_SECONDS
    prefix = "data:image/svg+xml;base64,"
    assert payload["image"].startswith(prefix)
    svg = base64.b64decode(payload["image"][len(prefix):]).decode("utf-8")
    assert "<svg" in svg
    assert "<path" in svg
    assert "<text" not in svg

    monkeypatch.setenv("TUANTUAN_EMAIL_OTP_ENABLED", "false")
    get_settings.cache_clear()
    assert client.get("/auth/config").json()["email_otp_captcha_required"] is False


def test_email_otp_login_request_requires_valid_single_use_captcha(otp_env, monkeypatch) -> None:
    now = [1_800_000_000.0]
    monkeypatch.setattr(captcha, "_now", lambda: now[0])
    client = TestClient(app)
    client.post("/auth/register", json={"email": "admin@example.com", "password": "a-long-test-password"}).raise_for_status()
    target_email = "captcha-login@example.com"

    missing = client.post("/auth/email-otp/login/request", json={"email": target_email})
    assert missing.status_code == 400
    assert otp_env.mail == []

    first = client.get("/auth/captcha").raise_for_status().json()
    expected = captcha._CHALLENGES[first["captcha_id"]][0]
    wrong = "AAAA" if expected != "AAAA" else "BBBB"
    bad = client.post(
        "/auth/email-otp/login/request",
        json={"email": target_email, "captcha_id": first["captcha_id"], "captcha_code": wrong},
    )
    assert bad.status_code == 400
    assert otp_env.mail == []
    # 失败后同一 captcha_id 立即作废，不能继续尝试正确值。
    retried = client.post(
        "/auth/email-otp/login/request",
        json={"email": target_email, "captcha_id": first["captcha_id"], "captcha_code": expected},
    )
    assert retried.status_code == 400
    assert otp_env.mail == []

    expired = client.get("/auth/captcha").raise_for_status().json()
    expired_code = captcha._CHALLENGES[expired["captcha_id"]][0]
    now[0] += captcha.CAPTCHA_TTL_SECONDS + 1
    stale = client.post(
        "/auth/email-otp/login/request",
        json={"email": target_email, "captcha_id": expired["captcha_id"], "captcha_code": expired_code},
    )
    assert stale.status_code == 400
    assert otp_env.mail == []

    fresh = client.get("/auth/captcha").raise_for_status().json()
    fresh_code = captcha._CHALLENGES[fresh["captcha_id"]][0]
    ok = client.post(
        "/auth/email-otp/login/request",
        json={
            "email": target_email,
            "captcha_id": fresh["captcha_id"],
            "captcha_code": f"  {fresh_code.lower()}  ",
        },
    )
    assert ok.status_code == 200
    assert ok.json() == {"ok": True}
    assert len(otp_env.mail) == 1

    reused = client.post(
        "/auth/email-otp/login/request",
        json={"email": target_email, "captcha_id": fresh["captcha_id"], "captcha_code": fresh_code},
    )
    assert reused.status_code == 400
    assert len(otp_env.mail) == 1


def test_captcha_issue_rate_limit(otp_env, monkeypatch) -> None:
    now = [1_800_000_000.0]
    monkeypatch.setattr(captcha, "_now", lambda: now[0])
    client = TestClient(app)

    for _ in range(40):
        assert client.get("/auth/captcha").status_code == 200

    limited = client.get("/auth/captcha")
    assert limited.status_code == 429

    now[0] += 61
    assert client.get("/auth/captcha").status_code == 200
