from __future__ import annotations

import time
from typing import Any
from fastapi import BackgroundTasks, File, HTTPException, Request, UploadFile
from fastapi.responses import Response
from ..api.schemas import (
    AccountUpdateIn, EmailBindConfirmIn, EmailBindRequestIn, EmailOtpAddressIn, EmailOtpCodeIn, EmailOtpEnableIn,
    EmailOtpLoginIn, EmailOtpLoginRequestIn, LoginIn, PasswordChangeIn, PasswordResetConfirmIn, PasswordResetTokenIn,
    PasswordSetIn, RegisterIn,
)
from ..auth import (
    QQ_ACCOUNT_SUFFIX,
    authenticate,
    authenticate_email_code_with_meta,
    avatar_path,
    change_password,
    confirm_email_bind,
    create_initial_user,
    current_user,
    delete_avatar,
    get_account,
    get_session_persistence,
    list_user_sessions,
    public_auth_config,
    refresh_web_session,
    register_user,
    request_email_bind_code,
    request_email_login_code,
    request_email_otp_enrollment,
    request_password_reset_code,
    request_security_verify_code,
    reset_password_by_email_code,
    reset_password_by_token,
    revoke_other_sessions,
    revoke_session,
    revoke_user_session,
    save_avatar,
    set_initial_password,
    update_account,
)
from ..captcha import issue_captcha, verify_captcha
from ..client_ip import resolve_client_ip
from ..email_otp import confirm_email_otp_enrollment, create_enrollment_ticket, email_otp_available, is_email_otp_enabled
from ..web_session import (
    WEB_SESSION_TTL, clear_web_session, request_authorization, resolve_web_session_ttl, set_web_session,
    wants_web_session, web_session_expiry, web_session_payload,
)
from fastapi import APIRouter


router = APIRouter()


@router.get("/auth/config")
def get_auth_config() -> dict[str, Any]:
    """返回登录页可用的认证方式和初始化状态。"""
    otp_available = email_otp_available()
    return {
        **public_auth_config(),
        "email_otp_available": otp_available,
        "email_otp_captcha_required": otp_available,
    }


@router.get("/auth/captcha")
def get_captcha(request: Request, response: Response) -> dict[str, Any]:
    """签发登录邮箱验证码前校验用的一次性图形验证码。"""
    response.headers["Cache-Control"] = "no-store"
    return issue_captcha(resolve_client_ip(request))


def _session_response(
    request: Request, response: Response, token: str, *, web: bool, persistent: bool | None = None,
) -> dict[str, Any]:
    user = get_account(int(current_user(f"Bearer {token}")["id"]))
    if web:
        set_web_session(request, response, token)
        is_persistent = persistent if persistent is not None else get_session_persistence(token)[0]
        if is_persistent:
            response.headers["X-Tuantuan-Session-Persistent"] = "1"
        return web_session_payload(token, user)
    return {"access_token": token, "token_type": "bearer", "user": user}


def _web_ttl_bounds(web: bool, remember_me: bool) -> tuple[int | None, int | None]:
    if not web:
        return None, None
    ttl, max_ttl = resolve_web_session_ttl(remember_me)
    return ttl, int(time.time()) + max_ttl


@router.post("/auth/login")
def login(payload: LoginIn, request: Request, response: Response) -> dict[str, Any]:
    web = wants_web_session(request)
    ttl, max_exp = _web_ttl_bounds(web, payload.remember_me)
    token = authenticate(
        payload.email,
        payload.password,
        client=resolve_client_ip(request),
        ttl_seconds=ttl,
        user_agent=request.headers.get("User-Agent"),
        persistent=web and payload.remember_me,
        max_expires_at=max_exp,
    )
    result = _session_response(request, response, token, web=web)
    user = result["user"]
    ticket = create_enrollment_ticket(user["id"], user["email"], token)
    if ticket is not None:
        result["email_otp_enrollment_ticket"] = ticket
    return result


def _require_email_otp() -> None:
    if not email_otp_available():
        raise HTTPException(503, "邮箱验证码暂不可用，请稍后再试")


@router.post("/auth/email-otp/login/request")
async def send_email_login_code(
    payload: EmailOtpLoginRequestIn, request: Request, background_tasks: BackgroundTasks,
) -> dict[str, bool]:
    """校验图形验证码并请求邮箱登录验证码。先返回统一结果，再查询账号并发信。"""
    _require_email_otp()
    if not verify_captcha(payload.captcha_id, payload.captcha_code):
        raise HTTPException(400, "图形验证码错误或已过期，请刷新后重试")
    # 查询账户和 SMTP 发信都放在响应之后，避免耗时泄露账号状态。
    background_tasks.add_task(request_email_login_code, payload.email, resolve_client_ip(request))
    return {"ok": True}


@router.post("/auth/email-otp/login/verify")
def login_by_email_code(payload: EmailOtpLoginIn, request: Request, response: Response) -> dict[str, object]:
    """校验登录码并按请求类型建立 Cookie 或 Bearer 会话。"""
    _require_email_otp()
    web = wants_web_session(request)
    ttl, max_exp = _web_ttl_bounds(web, payload.remember_me)
    token, account_created = authenticate_email_code_with_meta(
        payload.email,
        payload.code,
        ttl_seconds=ttl,
        invite_code=payload.invite_code,
        client=resolve_client_ip(request),
        user_agent=request.headers.get("User-Agent"),
        persistent=web and payload.remember_me,
        max_expires_at=max_exp,
    )
    result = _session_response(request, response, token, web=web, persistent=web and payload.remember_me)
    if account_created:
        result["account_created"] = True
    return result


@router.post("/auth/password-reset/request")
async def send_password_reset_code(
    payload: EmailOtpAddressIn, request: Request, background_tasks: BackgroundTasks,
) -> dict[str, bool]:
    """请求重置密码验证码。统一返回成功避免泄露邮箱是否已注册或已验证。"""
    _require_email_otp()
    background_tasks.add_task(request_password_reset_code, payload.email, resolve_client_ip(request))
    return {"ok": True}


@router.post("/auth/password-reset/confirm")
def confirm_password_reset(payload: PasswordResetConfirmIn, request: Request) -> dict[str, bool]:
    """核验重置码并设置新密码，成功后清空旧会话与登录锁定。"""
    _require_email_otp()
    reset_password_by_email_code(payload.email, payload.code, payload.new_password, client=resolve_client_ip(request))
    return {"ok": True}


@router.post("/auth/password-reset/token")
def confirm_password_reset_token(payload: PasswordResetTokenIn, request: Request) -> dict[str, bool]:
    """使用管理员生成的一次性口令重设密码。"""
    reset_password_by_token(payload.token, payload.new_password, client=resolve_client_ip(request))
    return {"ok": True}


def _request_user(request: Request) -> dict[str, Any]:
    cached = getattr(request.state, "user", None)
    if cached is not None:
        return cached
    return current_user(request_authorization(request))


@router.get("/auth/email-otp/status")
def get_email_otp_status(request: Request) -> dict[str, bool]:
    """返回当前账号是否支持及是否已启用邮箱验证码登录。"""
    user = _request_user(request)
    email = user["email"]
    return {
        "available": email_otp_available() and not email.endswith(QQ_ACCOUNT_SUFFIX),
        "enabled": is_email_otp_enabled(user["id"], email),
    }


@router.post("/auth/email-otp/enable/request")
def send_email_otp_enable_code(payload: EmailOtpEnableIn, request: Request) -> dict[str, bool]:
    """凭当前密码或本次密码登录凭据，向当前账号发送启用码。"""
    _require_email_otp()
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    request_email_otp_enrollment(
        user["id"], resolve_client_ip(request),
        password=payload.current_password, ticket=payload.enrollment_ticket, token=authorization.partition(" ")[2].strip(),
    )
    return {"ok": True}


@router.post("/auth/email-otp/enable/confirm")
def confirm_email_otp_enable(payload: EmailOtpCodeIn, request: Request) -> dict[str, bool]:
    """核验当前账号的启用码并记录启用状态。"""
    _require_email_otp()
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    if not confirm_email_otp_enrollment(user["id"], user["email"], payload.code, authorization.partition(" ")[2].strip()):
        raise HTTPException(422, "验证码无效或已过期，请检查后重试")
    return {"enabled": True}


@router.post("/auth/register")
def register(payload: RegisterIn, request: Request, response: Response) -> dict[str, Any]:
    web = wants_web_session(request)
    ttl, max_exp = _web_ttl_bounds(web, payload.remember_me)
    token = register_user(
        payload.email,
        payload.password,
        ttl_seconds=ttl,
        client=resolve_client_ip(request),
        user_agent=request.headers.get("User-Agent"),
        invite_code=payload.invite_code,
        turnstile_token=payload.turnstile_token,
        persistent=web and payload.remember_me,
        max_expires_at=max_exp,
    )
    return _session_response(request, response, token, web=web)


@router.post("/auth/bootstrap")
def bootstrap_admin(payload: RegisterIn, request: Request, response: Response) -> dict[str, Any]:
    web = wants_web_session(request)
    ttl, max_exp = _web_ttl_bounds(web, payload.remember_me)
    token = create_initial_user(
        payload.email,
        payload.password,
        ttl_seconds=ttl,
        client=resolve_client_ip(request),
        user_agent=request.headers.get("User-Agent"),
        persistent=web and payload.remember_me,
        max_expires_at=max_exp,
    )
    return _session_response(request, response, token, web=web)


@router.post("/auth/logout", status_code=204)
def logout(request: Request) -> Response:
    revoke_session(request_authorization(request), user=_request_user(request))
    response = Response(status_code=204)
    if "Authorization" not in request.headers:
        clear_web_session(request, response)
    return response


@router.post("/auth/session/refresh")
def refresh_session(request: Request, response: Response) -> dict[str, Any]:
    """为勾选保持登录的 Web 会话执行滑动续期；普通会话保持原过期时间不续期。"""
    authorization = request_authorization(request) or ""
    web = "Authorization" not in request.headers
    if not web:
        user = get_account(int(_request_user(request)["id"]))
        return {"user": user}
    refreshed = refresh_web_session(
        authorization,
        client=resolve_client_ip(request),
        user_agent=request.headers.get("User-Agent"),
    )
    if refreshed is None:
        raw_token = authorization.removeprefix("Bearer ")
        user = get_account(int(_request_user(request)["id"]))
        if get_session_persistence(raw_token)[0]:
            response.headers["X-Tuantuan-Session-Persistent"] = "1"
        return web_session_payload(raw_token, user)
    new_token, user = refreshed
    set_web_session(request, response, new_token)
    response.headers["X-Tuantuan-Session-Persistent"] = "1"
    return web_session_payload(new_token, user)


@router.get("/auth/me")
def get_current_user(request: Request, response: Response) -> dict[str, Any]:
    authorization = request_authorization(request) or ""
    user = get_account(int(_request_user(request)["id"]))
    if "Authorization" not in request.headers:
        raw_token = authorization.removeprefix("Bearer ")
        if get_session_persistence(raw_token)[0]:
            response.headers["X-Tuantuan-Session-Persistent"] = "1"
        return web_session_payload(raw_token, user)
    return {"user": user}


@router.patch("/auth/me")
def patch_current_user(payload: AccountUpdateIn, request: Request) -> dict[str, Any]:
    user = _request_user(request)
    return {"user": update_account(int(user["id"]), payload.display_name)}


@router.post("/auth/me/password")
def change_current_password(payload: PasswordChangeIn, request: Request, response: Response) -> dict[str, Any]:
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    web = "Authorization" not in request.headers
    raw_token = authorization.removeprefix("Bearer ")
    persistent, max_exp = get_session_persistence(raw_token)
    token = change_password(
        int(user["id"]), payload.current_password, payload.new_password,
        client=resolve_client_ip(request),
        expires_at=web_session_expiry(raw_token) if web else None,
        user_agent=request.headers.get("User-Agent"),
        persistent=persistent,
        max_expires_at=max_exp,
    )
    return _session_response(request, response, token, web=web)


@router.post("/auth/me/security-code/request")
def request_security_code(request: Request) -> dict[str, bool]:
    """为无密码邮箱账号发送原邮箱安全身份确认码。"""
    _require_email_otp()
    user = _request_user(request)
    request_security_verify_code(int(user["id"]), resolve_client_ip(request))
    return {"ok": True}


@router.post("/auth/me/password/set")
def set_current_password(payload: PasswordSetIn, request: Request, response: Response) -> dict[str, Any]:
    """为纯验证码登录或绑定邮箱后的账号首次设置登录密码。"""
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    web = "Authorization" not in request.headers
    raw_token = authorization.removeprefix("Bearer ")
    persistent, max_exp = get_session_persistence(raw_token)
    token = set_initial_password(
        int(user["id"]), payload.new_password,
        expires_at=web_session_expiry(raw_token) if web else None,
        client=resolve_client_ip(request),
        user_agent=request.headers.get("User-Agent"),
        persistent=persistent,
        max_expires_at=max_exp,
        current_token=raw_token,
        verification_code=payload.verification_code,
    )
    return _session_response(request, response, token, web=web, persistent=persistent)


@router.post("/auth/me/email/request")
def request_email_bind(payload: EmailBindRequestIn, request: Request) -> dict[str, bool]:
    """向新邮箱发送绑定或换绑验证码。"""
    _require_email_otp()
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    request_email_bind_code(
        int(user["id"]),
        payload.email,
        resolve_client_ip(request),
        current_password=payload.current_password,
        current_token=authorization.removeprefix("Bearer "),
        verification_code=payload.verification_code,
    )
    return {"ok": True}


@router.post("/auth/me/email/confirm")
def confirm_email_bind_route(payload: EmailBindConfirmIn, request: Request, response: Response) -> dict[str, Any]:
    """验证新邮箱验证码并完成邮箱绑定或换绑。"""
    _require_email_otp()
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    web = "Authorization" not in request.headers
    raw_token = authorization.removeprefix("Bearer ")
    persistent, max_exp = get_session_persistence(raw_token)
    token = confirm_email_bind(
        int(user["id"]),
        payload.email,
        payload.code,
        expires_at=web_session_expiry(raw_token) if web else None,
        client=resolve_client_ip(request),
        user_agent=request.headers.get("User-Agent"),
        persistent=persistent,
        max_expires_at=max_exp,
    )
    return _session_response(request, response, token, web=web)


@router.get("/auth/me/sessions")
def get_my_sessions(request: Request) -> dict[str, Any]:
    """列出当前用户的活跃登录设备会话。"""
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    raw_token = authorization.partition(" ")[2].strip()
    return {"items": list_user_sessions(int(user["id"]), raw_token)}


@router.delete("/auth/me/sessions/{session_id}")
def delete_my_session(session_id: str, request: Request) -> dict[str, bool]:
    """下线指定非当前设备会话。"""
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    raw_token = authorization.partition(" ")[2].strip()
    revoked = revoke_user_session(int(user["id"]), session_id, raw_token)
    if not revoked:
        raise HTTPException(status_code=404, detail="会话不存在或已失效")
    return {"ok": True}


@router.post("/auth/me/sessions/revoke-others")
def revoke_my_other_sessions(request: Request) -> dict[str, int]:
    """下线除当前设备外的其他所有活跃会话。"""
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    raw_token = authorization.partition(" ")[2].strip()
    return {"revoked": revoke_other_sessions(int(user["id"]), raw_token)}


@router.get("/auth/me/avatar")
def get_current_avatar(request: Request) -> Response:
    user = _request_user(request)
    path = avatar_path(int(user["id"]))
    if path is None:
        raise HTTPException(status_code=404, detail="还没有上传头像")
    return Response(content=path.read_bytes(), media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"})


@router.post("/auth/me/avatar")
async def upload_current_avatar(request: Request, file: UploadFile = File(...)) -> dict[str, Any]:
    user = _request_user(request)
    try:
        content = await file.read(2 * 1024 * 1024 + 1)
        account = save_avatar(int(user["id"]), file.filename or "avatar.jpg", content)
    finally:
        await file.close()
    return {"user": account}


@router.delete("/auth/me/avatar")
def remove_current_avatar(request: Request) -> dict[str, Any]:
    user = _request_user(request)
    return {"user": delete_avatar(int(user["id"]))}
