import ssl
from email import policy
from email.parser import BytesParser

import pytest

from app import email_otp
from app.config import Settings


@pytest.mark.parametrize(
    ("purpose", "security", "port", "subject", "opening", "entry", "ignore"),
    [
        (
            "login", "ssl", 465, "你的团团登录验证码", "你正在使用邮箱验证码登录团团。",
            "请在团团登录页输入这 6 位数字。", "如果你没有发起登录，可忽略这封邮件。",
        ),
        (
            "enable", "starttls", 587, "确认启用团团邮箱验证码登录", "你正在为团团账号启用邮箱验证码登录。",
            "请在团团的开通提示或账号设置页输入这 6 位数字。", "如果你没有发起启用操作，可忽略这封邮件。",
        ),
        (
            "register", "ssl", 465, "你的团团登录验证码", "你正在使用邮箱验证码创建团团账号。",
            "请在团团登录页输入这 6 位数字。", "如果你没有发起此操作，可忽略这封邮件。",
        ),
    ],
)
def test_email_otp_mime_and_tls(monkeypatch, purpose, security, port, subject, opening, entry, ignore):
    calls = []
    messages = []
    password = "test-smtp-password"
    settings = Settings(
        email_otp_smtp_host="smtp.example.test",
        email_otp_smtp_port=port,
        email_otp_smtp_security=security,
        email_otp_smtp_username="sender@example.test",
        email_otp_smtp_password=password,
        email_otp_smtp_from_address="sender@example.test",
    )

    def check_context(context):
        assert context.verify_mode == ssl.CERT_REQUIRED
        assert context.check_hostname is True

    class FakeSmtp:
        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def starttls(self, *, context):
            check_context(context)
            calls.append("starttls")

        def login(self, username, secret):
            assert (username, secret) == ("sender@example.test", password)
            calls.append("login")

        def send_message(self, message):
            messages.append(message.as_bytes(policy=policy.SMTP))
            calls.append("send")

    def connect(host, remote_port, *, timeout):
        assert (host, remote_port) == ("smtp.example.test", port)
        assert timeout > 0
        calls.append("connect")
        return FakeSmtp()

    def connect_ssl(host, remote_port, *, timeout, context):
        check_context(context)
        calls.append("ssl")
        return connect(host, remote_port, timeout=timeout)

    monkeypatch.setattr(email_otp.smtplib, "SMTP", connect)
    monkeypatch.setattr(email_otp.smtplib, "SMTP_SSL", connect_ssl)
    email_otp._send_email(settings, purpose=purpose, email="recipient@example.test", code="012345")

    expected_transport = ["ssl", "connect"] if security == "ssl" else ["connect", "starttls"]
    assert calls == [*expected_transport, "login", "send"]
    assert len(messages) == 1
    assert password.encode() not in messages[0]
    message = BytesParser(policy=policy.default).parsebytes(messages[0])
    assert message["Subject"] == subject
    assert message["From"].addresses[0].display_name == "团团"
    assert message["From"].addresses[0].addr_spec == "sender@example.test"
    assert message["To"].addresses[0].addr_spec == "recipient@example.test"
    assert message.get_content_type() == "multipart/alternative"
    plain, html = [part.get_content() for part in message.iter_parts()]
    assert "012345" in plain.splitlines()
    assert "<strong>012345</strong>" in html
    for line in (opening, entry, ignore, "验证码将在 5 分钟后失效，仅可使用一次。", "请勿向他人透露验证码。"):
        assert line in plain
        assert line in html
