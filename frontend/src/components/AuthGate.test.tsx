import { act, cleanup, fireEvent, render as renderComponent, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthGate, type AuthUser } from "./AuthGate";
import { createApiClient } from "../api/client";
import { SESSION_HEADER } from "../api/sessionHeaders";
import { tokenStorageKey } from "../features/auth/session";
import { ThemeProvider, THEME_STORAGE_KEY } from "../features/appearance/ThemeProvider";

function render(element: ReactElement) {
  return renderComponent(element, { wrapper: ThemeProvider });
}

function authConfig(setupRequired = false) {
  return new Response(JSON.stringify({ enabled: true, setup_required: setupRequired, registration_open: true }), { status: 200 });
}

function cookieSession(sessionId: string, user: AuthUser = { email: "owner@example.com" }, expiresAt = Math.floor(Date.now() / 1000) + 60) {
  return Response.json({ session_id: sessionId, user, expires_at: expiresAt });
}

function missingCookie() {
  return Response.json({ detail: "登录状态已失效，请重新登录" }, { status: 401 });
}

function noCookieOnRestore(handler: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/auth/me")) {
      expect(new Headers(init?.headers).get(SESSION_HEADER)).toBe("cookie");
      return missingCookie();
    }
    return handler(input, init);
  });
}

describe("AuthGate", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
    window.sessionStorage.clear();
    window.localStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
    document.documentElement.style.colorScheme = "";
  });

  it("keeps the QQ entry hidden when the server has no QQ configuration field", async () => {
    vi.stubGlobal("fetch", noCookieOnRestore(() => authConfig()));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    expect(screen.queryByRole("button", { name: "使用 QQ 登录" })).not.toBeInTheDocument();
  });

  it("重置密码时只保留表单标题", async () => {
    vi.stubGlobal("fetch", noCookieOnRestore(() => Response.json({ setup_required: false, email_otp_available: true })));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "忘记密码？" }));
    expect(screen.queryByText("从对话开始，让工作更简单")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "返回登录" }));
    expect(screen.getByText("从对话开始，让工作更简单")).toBeInTheDocument();
  });

  it.each([["qq", "使用 QQ 登录"], ["email-otp", "使用邮箱验证码登录"]])("标记上次使用的 %s 登录方式", async (method, name) => {
    window.localStorage.setItem("tuantuan-last-login", method);
    vi.stubGlobal("fetch", noCookieOnRestore(() => Response.json({ setup_required: false, qq_enabled: true, email_otp_available: true })));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    expect(await screen.findByRole("button", { name })).toHaveAccessibleDescription("上次使用");
    expect(screen.getAllByText("上次使用")).toHaveLength(1);
  });

  it("QQ 登录成功后记录登录方式", async () => {
    window.history.replaceState(null, "", "/?qq_auth=login");
    vi.stubGlobal("fetch", noCookieOnRestore(() => cookieSession("qq-session")));
    render(<AuthGate apiBase={window.location.origin}>{() => <div>已进入应用</div>}</AuthGate>);
    await screen.findByText("已进入应用");
    expect(window.localStorage.getItem("tuantuan-last-login")).toBe("qq");
  });

  it.each([undefined, false, "true"])("hides email code login when availability is %s", async (available) => {
    vi.stubGlobal("fetch", noCookieOnRestore(() => Response.json({ setup_required: false, email_otp_available: available })));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    await screen.findByLabelText("密码");
    expect(screen.queryByRole("button", { name: "使用邮箱验证码登录" })).not.toBeInTheDocument();
  });

  it.each([false, true])("uses the normal Cookie session after email verification, new account: %s", async (newAccount) => {
    const user = { email: "owner@example.com", ...(newAccount && { password_enabled: false }) };
    const verifyCode = vi.fn((code: string) => code === "012345"
      ? cookieSession("email-code-session", user)
      : Response.json({ detail: "验证码错误或已过期" }, { status: 400 }));
    const fetchMock = noCookieOnRestore((input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return Response.json({ setup_required: false, email_otp_available: true });
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body));
      if (path === "/auth/email-otp/login/request") {
        expect(body).toEqual({ email: "owner@example.com" });
        return Response.json({ ok: true });
      }
      expect(path).toBe("/auth/email-otp/login/verify");
      expect(new Headers(init?.headers).get(SESSION_HEADER)).toBe("cookie");
      expect(body).toEqual({ email: "owner@example.com", code: expect.any(String) });
      return verifyCode(body.code);
    });
    vi.stubGlobal("fetch", fetchMock);
    const renderSession = vi.fn((token: string) => <div>{token}</div>);
    render(<AuthGate apiBase={window.location.origin}>{renderSession}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "使用邮箱验证码登录" }));
    expect(screen.queryByLabelText("密码")).not.toBeInTheDocument();
    expect(screen.getByText("新邮箱验证后将自动创建账号。")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: " OWNER@example.com " } });
    fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
    const code = await screen.findByRole("textbox", { name: "邮箱验证码" });
    expect(code).toHaveFocus();
    expect(code).toHaveAttribute("autocomplete", "one-time-code");
    expect(screen.queryByText(/前往「设置 → 账号」验证/)).not.toBeInTheDocument();
    fireEvent.change(code, { target: { value: "123" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(screen.getByRole("alert")).toHaveTextContent("请输入 6 位数字验证码");
    expect(code).toHaveAccessibleDescription("请输入 6 位数字验证码");
    expect(verifyCode).not.toHaveBeenCalled();
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("验证码错误或已过期");
    expect(code).toHaveFocus();
    fireEvent.change(code, { target: { value: "012345" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await screen.findByText("cookie:email-code-session");
    expect(renderSession).toHaveBeenLastCalledWith("cookie:email-code-session", expect.any(Function), user, expect.any(Function));
    expect(verifyCode.mock.calls).toEqual([["123456"], ["012345"]]);
    expect(window.sessionStorage.getItem(tokenStorageKey)).toBeNull();
  });

  it("enters the app after a legacy password login without asking to verify email", async () => {
    const fetchMock = noCookieOnRestore((input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return Response.json({ setup_required: false, email_otp_available: true });
      expect(path).toBe("/auth/login");
      return Response.json({
        session_id: "legacy-session", expires_at: Math.floor(Date.now() / 1000) + 60,
        user: { email: "owner@example.com" }, email_otp_enrollment_ticket: "legacy-ticket"
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{(token) => <div>{token}</div>}</AuthGate>);
    fireEvent.change(await screen.findByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "old-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByText("cookie:legacy-session")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "验证你的邮箱" })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/auth/email-otp/enable/"))).toBe(false);
  });

  it("clears the code step when the email or login method changes", async () => {
    let finishResend!: (response: Response) => void;
    const pendingResend = new Promise<Response>((resolve) => { finishResend = resolve; });
    const requestCode = vi.fn<() => Response | Promise<Response>>(() => Response.json({ ok: true }))
      .mockReturnValueOnce(Response.json({ ok: true }))
      .mockReturnValueOnce(pendingResend);
    const fetchMock = noCookieOnRestore((input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return Response.json({ setup_required: false, email_otp_available: true });
      if (path === "/auth/email-otp/login/verify") return Response.json({ detail: "验证码错误或已过期" }, { status: 400 });
      return requestCode();
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    const switchToCode = await screen.findByRole("button", { name: "使用邮箱验证码登录" });
    fireEvent.click(switchToCode);
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "获取验证码" })); });
    const code = screen.getByLabelText("邮箱验证码");
    const resend = screen.getByRole("button", { name: "60 秒后可重发" });
    expect(screen.getByRole("status")).toHaveTextContent("验证码发送成功");
    expect(screen.queryByText(/验证码请求已受理/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^登录$/ })).toBeEnabled();
    expect(resend).toBeDisabled();
    fireEvent.click(resend);
    expect(requestCode).toHaveBeenCalledTimes(1);
    fireEvent.change(code, { target: { value: "012345" } });

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(resend).toHaveAccessibleName("57 秒后可重发");
    act(() => vi.advanceTimersByTime(56_000));
    expect(resend).toHaveAccessibleName("1 秒后可重发");
    expect(resend).toBeDisabled();
    act(() => vi.advanceTimersByTime(1000));
    expect(resend).toHaveAccessibleName("重新发送验证码");
    expect(resend).toBeEnabled();
    fireEvent.click(resend);
    expect(resend).toHaveAccessibleName("发送中…");
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(resend).toBeDisabled();
    await act(async () => { finishResend(Response.json({ ok: true })); });
    expect(resend).toHaveAccessibleName("60 秒后可重发");
    expect(screen.getByRole("status")).toHaveTextContent("验证码发送成功");
    expect(code).toHaveValue("012345");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "other@example.com" } });
    expect(screen.queryByLabelText("邮箱验证码")).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "获取验证码" })); });
    expect(screen.getByLabelText("邮箱验证码")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "返回密码登录" }));
    expect(screen.getByLabelText("密码")).toHaveValue("");
    fireEvent.click(switchToCode);
    expect(screen.queryByLabelText("邮箱验证码")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "获取验证码" })).toBeEnabled();
  });

  it("shows QQ login without starting authorization when QQ is disabled", async () => {
    const fetchMock = noCookieOnRestore(() => Response.json({ qq_enabled: false, setup_required: false }));
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    const button = await screen.findByRole("button", { name: "使用 QQ 登录" });
    expect(button).toBeVisible();
    expect(button).toBeDisabled();
    expect(button).not.toHaveAccessibleDescription();
    expect(screen.queryByText(/QQ 登录暂未开通/)).not.toBeInTheDocument();
    expect(screen.queryByText(/只保存在这台设备/)).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "登录" })).toBeEnabled();
  });

  it("offers password, email code and QQ login together when enabled", async () => {
    vi.stubGlobal("fetch", noCookieOnRestore(() => Response.json({ qq_enabled: true, email_otp_available: true, setup_required: false })));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    const qqButton = await screen.findByRole("button", { name: "使用 QQ 登录" });
    expect(qqButton).toBeEnabled();
    expect(qqButton).not.toHaveAccessibleDescription();
    expect(screen.getByRole("form", { name: "欢迎登录" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "登录" })).toBeEnabled();
    expect(screen.getByLabelText("密码")).toBeEnabled();
    const methodSwitch = screen.getByRole("button", { name: "使用邮箱验证码登录" });
    const loginOptions = screen.getByRole("group", { name: "其他登录方式" });
    expect(loginOptions).toContainElement(methodSwitch);
    expect(loginOptions).toContainElement(qqButton);
    methodSwitch.focus();
    fireEvent.click(methodSwitch);
    expect(screen.getByRole("button", { name: "获取验证码" })).toBeEnabled();
    expect(qqButton).toBeEnabled();
    const backToPassword = screen.getByRole("button", { name: "返回密码登录" });
    expect(screen.getByLabelText("邮箱")).toHaveFocus();
    expect(backToPassword).not.toHaveFocus();
    fireEvent.click(backToPassword);
    expect(screen.getByLabelText("邮箱")).toHaveFocus();
    expect(screen.getByLabelText("密码")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "切换到注册" }));
    expect(screen.getByRole("button", { name: "使用 QQ 注册" })).toBeEnabled();
    expect(screen.getByRole("heading", { name: "创建团团账户" })).toBeInTheDocument();
  });

  it("exchanges the QQ return once and removes the return flag", async () => {
    window.history.replaceState(null, "", "/?qq_auth=login");
    const fetchMock = noCookieOnRestore((input, init) => {
      if (String(input).endsWith("/auth/qq/finish")) {
        expect(init?.method).toBe("POST");
        const headers = new Headers(init?.headers);
        expect(headers.get(SESSION_HEADER)).toBe("cookie");
        expect(headers.has("Authorization")).toBe(false);
        return cookieSession("qq-session", { email: "internal@qq.tuantuan.invalid" });
      }
      return authConfig();
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{(token) => <div>{token}</div>}</AuthGate>);
    await screen.findByText("cookie:qq-session");
    expect(window.sessionStorage.getItem(tokenStorageKey)).toBeNull();
    expect(window.location.search).toBe("");
    expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/auth/qq/finish"))).toHaveLength(1);
  });

  it("creates a QQ account only after the user chooses to create one", async () => {
    window.history.replaceState(null, "", "/?qq_auth=login");
    const decisions: string[] = [];
    vi.stubGlobal("fetch", noCookieOnRestore((input, init) => {
      if (!String(input).endsWith("/auth/qq/finish")) return authConfig();
      expect(new Headers(init?.headers).get(SESSION_HEADER)).toBe("cookie");
      if (!init?.body) return Response.json({ confirmation: "first-qq" });
      const { action, confirmation } = JSON.parse(String(init.body));
      expect(confirmation).toBe("first-qq");
      decisions.push(action);
      return cookieSession("new-qq-session", { email: "internal@qq.tuantuan.invalid" });
    }));

    render(<AuthGate apiBase={window.location.origin}>{(token) => <div>{token}</div>}</AuthGate>);
    const create = await screen.findByRole("button", { name: "创建新账号" });
    expect(decisions).toEqual([]);
    expect(window.sessionStorage.getItem(tokenStorageKey)).toBeNull();
    fireEvent.click(create);
    await screen.findByText("cookie:new-qq-session");
    expect(window.sessionStorage.getItem(tokenStorageKey)).toBeNull();
    expect(decisions).toEqual(["create"]);
    expect(window.location.search).toBe("");
  });

  it("does not apply a late QQ registration response after leaving the sign-in page", async () => {
    window.history.replaceState(null, "", "/?qq_auth=login");
    let finishRegistration: (response: Response) => void = () => {};
    const pending = new Promise<Response>(resolve => { finishRegistration = resolve; });
    vi.stubGlobal("fetch", noCookieOnRestore((_input, init) =>
      init?.body ? pending : Response.json({ confirmation: "first-qq" })
    ));

    const { unmount } = render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "创建新账号" }));
    unmount();
    await act(async () => finishRegistration(Response.json({
      access_token: "late-qq-session", user: { id: 2, email: "internal@qq.tuantuan.invalid", qq_only: true }
    })));
    expect(window.sessionStorage.getItem(tokenStorageKey)).toBeNull();
    expect(window.location.search).toBe("?qq_auth=login");
  });

  it("binds the authorized QQ only after signing in to an existing email account", async () => {
    window.history.replaceState(null, "", "/?qq_auth=login");
    const existing = { id: 1, email: "owner@example.com", qq_bound: false };
    const fetchMock = noCookieOnRestore((input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return authConfig();
      if (path === "/auth/login") {
        if (JSON.parse(String(init?.body)).email === "unknown@example.com") {
          return Response.json({ detail: "该邮箱尚未注册" }, { status: 404 });
        }
        expect(new Headers(init?.headers).get(SESSION_HEADER)).toBe("cookie");
        return cookieSession("existing-session", existing);
      }
      if (path === "/auth/qq/finish" && !init?.body) return Response.json({ confirmation: "first-qq" });
      if (path === "/auth/qq/finish") {
        const headers = new Headers(init?.headers);
        expect(headers.get(SESSION_HEADER)).toBe("existing-session");
        expect(headers.has("Authorization")).toBe(false);
        expect(JSON.parse(String(init?.body))).toEqual({ action: "bind", confirmation: "first-qq" });
        return Response.json({ user: { ...existing, qq_bound: true } });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AuthGate apiBase={window.location.origin}>{(token, _, user) => <div>{token} {user.qq_bound ? "已绑定" : "未绑定"}</div>}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "登录已有账号并绑定" }));
    fireEvent.change(await screen.findByLabelText("邮箱"), { target: { value: "unknown@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "example-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录并绑定 QQ" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("该邮箱尚未注册");
    expect(screen.queryByRole("button", { name: "创建并登录" })).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem(tokenStorageKey)).toBeNull();
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: existing.email } });
    fireEvent.click(screen.getByRole("button", { name: "登录并绑定 QQ" }));
    await screen.findByText("cookie:existing-session 已绑定");
    expect(window.sessionStorage.getItem(tokenStorageKey)).toBeNull();
    expect(window.location.search).toBe("");
  });

  it.each(["login", "register"])("requests a Cookie session for email %s and restores it after reopening", async (action) => {
    const apiBase = window.location.origin;
    let signedIn = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return authConfig();
      const headers = new Headers(init?.headers);
      expect(headers.get(SESSION_HEADER)).toBe("cookie");
      expect(headers.has("Authorization")).toBe(false);
      if (path === `/auth/${action}`) signedIn = true;
      else expect(path).toBe("/auth/me");
      return signedIn ? cookieSession("email-session") : missingCookie();
    });
    vi.stubGlobal("fetch", fetchMock);
    const gate = () => <AuthGate apiBase={apiBase}>{(_token, _logout, user) => <div>{user.email}</div>}</AuthGate>;
    const initial = render(gate());
    const email = await screen.findByLabelText("邮箱");
    expect(screen.queryByText("登录状态已失效，请重新登录")).not.toBeInTheDocument();
    if (action === "register") fireEvent.click(screen.getByRole("button", { name: "切换到注册" }));
    fireEvent.change(email, { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a memorable test phrase" } });
    if (action === "register") fireEvent.change(screen.getByLabelText("确认密码"), { target: { value: "a memorable test phrase" } });
    fireEvent.click(screen.getByRole("button", { name: action === "register" ? "创建账号" : "登录" }));
    await screen.findByText("owner@example.com");
    expect(window.sessionStorage.getItem(tokenStorageKey)).toBeNull();
    expect(window.localStorage.getItem(tokenStorageKey)).toBeNull();
    expect(window.localStorage.getItem("tuantuan-last-login")).toBe("password");

    initial.unmount();
    fetchMock.mockClear();
    render(gate());
    await screen.findByText("owner@example.com");
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${apiBase}/auth/me`, expect.objectContaining({ cache: "no-store" }));
    expect(window.sessionStorage.getItem(tokenStorageKey)).toBeNull();
  });

  it.each(["bind", "login"])("waits for Cookie restore before handling the QQ %s callback", async (intent) => {
    window.history.replaceState(null, "", `/?qq_auth=${intent}`);
    let finishRestore!: (response: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/auth/me")) return new Promise<Response>((resolve) => { finishRestore = resolve; });
      expect(String(input)).toMatch(/\/auth\/qq\/finish$/);
      expect(new Headers(init?.headers).get(SESSION_HEADER)).toBe("restored-session");
      return Response.json({ user: { email: "owner@example.com", qq_bound: true } });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{(token, _logout, user) => <div>{token} {user.qq_bound ? "已绑定" : "未绑定"}</div>}</AuthGate>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => finishRestore(cookieSession("restored-session")));
    if (intent === "bind") {
      expect(await screen.findByText("cookie:restored-session 已绑定")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } else {
      expect(await screen.findByText("请先退出当前账户，再使用 QQ 登录。")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    expect(window.location.search).toBe("");
  });

  it("keeps a newer Cookie session when a public login or an old request returns 401", async () => {
    const apiBase = window.location.origin;
    let rejectOldRequest!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/me") return cookieSession("old-session");
      if (path === "/auth/config") return authConfig();
      const header = new Headers(init?.headers).get(SESSION_HEADER);
      if (path === "/protected" && header === "old-session") return new Promise<Response>((resolve) => { rejectOldRequest = resolve; });
      expect(header).toBe(path === "/auth/login" ? "cookie" : "new-session");
      return missingCookie();
    }));
    render(<AuthGate apiBase={apiBase}>{(token, _logout, user, update) => <>
      <div>{token}</div>
      <button onClick={() => { void createApiClient(apiBase, token)("/protected").catch(() => {}); }}>加载资料</button>
      <button onClick={() => update("cookie:new-session", user, Date.now() + 60_000)}>轮换会话</button>
    </>}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "加载资料" }));
    fireEvent.click(screen.getByRole("button", { name: "轮换会话" }));
    await act(async () => {
      rejectOldRequest(missingCookie());
      await expect(createApiClient(apiBase)("/auth/login", { method: "POST", headers: { [SESSION_HEADER]: "cookie" } })).rejects.toMatchObject({ status: 401 });
    });
    expect(screen.getByText("cookie:new-session")).toBeInTheDocument();
    expect(window.sessionStorage.getItem(tokenStorageKey)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "加载资料" }));
    await screen.findByLabelText("邮箱");
    expect(screen.getByRole("status")).toHaveTextContent("登录状态已失效，请重新登录");
  });

  it("expires a restored Cookie session at the server deadline after password rotation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T00:00:00Z"));
    const expiresAt = Date.now() + 2000;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/auth/me")
      ? cookieSession("before-rotation", undefined, expiresAt / 1000) : authConfig()));
    await act(async () => { render(<AuthGate apiBase={window.location.origin}>{(token, _logout, user, update) => (
      <button onClick={() => update("cookie:after-rotation", user, expiresAt)}>{token}</button>
    )}</AuthGate>); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    fireEvent.click(screen.getByRole("button", { name: "cookie:before-rotation" }));
    expect(screen.getByRole("button", { name: "cookie:after-rotation" })).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByLabelText("邮箱")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("登录已到期");
  });

  it.each(["light", "dark"] as const)("switches the saved %s theme from the public navigation and preserves it on remount", async initial => {
    const labels = { light: "浅色", dark: "深色" } as const;
    const nextFor = { light: "dark", dark: "light" } as const;
    const labelFor = (value: keyof typeof labels) => `当前${labels[value]}，点击切换到${labels[nextFor[value]]}`;
    localStorage.setItem(THEME_STORAGE_KEY, initial);
    vi.stubGlobal("fetch", vi.fn(async () => authConfig()));
    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    const next = nextFor[initial];
    const toggle = screen.getByRole("button", { name: labelFor(initial) });
    expect(screen.getByRole("navigation", { name: "公共导航" })).toContainElement(toggle);
    expect(toggle.closest("form")).toBeNull();
    expect(toggle).toHaveAttribute("type", "button");
    fireEvent.click(toggle);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe(next);
    cleanup();
    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    expect(screen.getByRole("button", { name: labelFor(next) })).toBeVisible();
  });

  it("validates an existing session without requesting sign-in configuration", async () => {
    window.sessionStorage.setItem("tuantuan-auth-token", "saved-token");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/auth/me")) {
        return new Response(JSON.stringify({ user: { email: "owner@example.com" } }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AuthGate apiBase="https://app.example.com">{() => <div>应用已就绪</div>}</AuthGate>);

    await screen.findByText("应用已就绪");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBe("saved-token");
  });

  it("keeps a saved session when the backend is briefly unavailable", async () => {
    window.sessionStorage.setItem("tuantuan-auth-token", "saved-token");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));

    render(<AuthGate apiBase="https://app.example.com">{() => <div>应用已就绪</div>}</AuthGate>);

    expect(await screen.findByText("登录服务暂时不可用，请重新连接。正在自动重试…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新连接" })).toBeInTheDocument();
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBe("saved-token");
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
  });

  it("renders unified fullscreen loading instead of auth shell while restoring session", async () => {
    window.sessionStorage.setItem("tuantuan-auth-token", "saved-token");
    let rejectRestore!: (reason: unknown) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((_resolve, reject) => { rejectRestore = reject; })));

    const view = render(<AuthGate apiBase="https://app.example.com">{() => <div>应用已就绪</div>}</AuthGate>);

    const loading = screen.getByRole("status");
    expect(loading).toHaveClass("page-loading", "is-fullscreen");
    expect(loading).toHaveTextContent("正在启动 团团…");
    expect(view.container.querySelector(".auth-gate-status")).toBeNull();

    await act(async () => {
      rejectRestore(new TypeError("Failed to fetch"));
    });
    expect(await screen.findByRole("button", { name: "重新连接" })).toBeInTheDocument();
    expect(view.container.querySelector(".auth-gate-status")).not.toBeNull();
  });

  it("only signs out when the saved token is rejected", async () => {
    window.sessionStorage.setItem("tuantuan-auth-token", "expired-token");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith("/auth/me")) {
        return new Response(JSON.stringify({ detail: "登录状态已失效，请重新登录" }), { status: 401 });
      }
      if (path.endsWith("/auth/config")) return authConfig();
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AuthGate apiBase="https://app.example.com">{() => <div>应用已就绪</div>}</AuthGate>);

    expect(await screen.findByLabelText("邮箱")).toBeInTheDocument();
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBeNull();
  });

  it("renders a local-only account form without a captcha", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/auth/config")) return authConfig();
      throw new Error(`Unexpected request: ${String(input)}`);
    }));

    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);

    expect(await screen.findByLabelText("邮箱")).toHaveAttribute("autocomplete", "username");
    expect(screen.getByLabelText("密码")).toHaveAttribute("autocomplete", "current-password");
    expect(screen.queryByLabelText("验证码")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("保持登录")).not.toBeInTheDocument();
    expect(screen.getByText("账户、资料和对话只保存在这台设备上，不是云端账号。")).toBeInTheDocument();
    expect(screen.getByRole("main")).toHaveClass("auth-gate");
    const brand = screen.getByRole("heading", { name: "TuanTuan" });
    expect(within(brand).getByRole("img", { name: "TuanTuan" })).toBeVisible();
    expect(screen.getByText("从对话开始，让工作更简单")).toBeInTheDocument();
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    expect(screen.queryByText(/沉淀到你的本地知识库/)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "关于 团团" })).not.toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "公共导航" })).toContainElement(screen.getByRole("button", { name: "交流群" }));

    fireEvent.click(screen.getByRole("button", { name: "显示密码" }));
    expect(screen.getByLabelText("密码")).toHaveAttribute("type", "text");
    fireEvent.click(screen.getByRole("button", { name: "隐藏密码" }));
    expect(screen.getByLabelText("密码")).toHaveAttribute("type", "password");
  });

  it.each([
    ["密码不正确", "密码不正确，请重新输入。"],
    ["邮箱或密码不正确", "邮箱或密码不正确，请核对后重试。"]
  ])("shows a password error without offering account creation: %s", async (detail, expected) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/auth/config")) return authConfig();
      if (path.endsWith("/auth/login") && init?.method === "POST") {
        return new Response(JSON.stringify({ detail }), { status: 401, headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
    await waitFor(() => expect(screen.getByLabelText("密码")).toHaveFocus());
    expect(screen.queryByRole("button", { name: "创建并登录" })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("creates and signs in an unknown account only after accepting the creation notice", async () => {
    let finishRegistration: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/auth/config")) return authConfig();
      if (path.endsWith("/auth/login")) return new Response(JSON.stringify({ detail: "该邮箱尚未注册" }), { status: 404 });
      if (path.endsWith("/auth/register")) {
        expect(JSON.parse(String(init?.body))).toEqual({ email: "new@example.com", password: "rkt9876543!" });
        return new Promise<Response>((resolve) => { finishRegistration = resolve; });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase="https://app.example.com">{(_token, _logout, user) => <div>已进入 {user.email}</div>}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: " New@Example.com " } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "rkt9876543!" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    const create = await screen.findByRole("button", { name: "创建并登录" });
    expect(screen.getByText(/该邮箱尚未注册。确认邮箱无误后/)).toHaveTextContent("使用当前邮箱和密码创建本地账户，并自动登录");
    expect(screen.getByLabelText("密码")).toHaveValue("rkt9876543!");
    expect(screen.queryByLabelText("确认密码")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("button", { name: "正在创建…" })).toBeDisabled();
    finishRegistration(new Response(JSON.stringify({ access_token: "new-token", user: { email: "new@example.com" } }), { status: 200 }));
    expect(await screen.findByText("已进入 new@example.com")).toBeInTheDocument();
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBe("new-token");
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
  });

  it.each(["short", "passwordpassword"])("enforces the new password policy before creating from login: %s", async (password) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith("/auth/config")) return authConfig();
      if (path.endsWith("/auth/login")) return new Response(JSON.stringify({ detail: "该邮箱尚未注册" }), { status: 404 });
      if (path.endsWith("/auth/register")) return new Response(JSON.stringify({ access_token: "new-token", user: { email: "new@example.com" } }), { status: 200 });
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase="https://app.example.com">{() => <div>应用已就绪</div>}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "new@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: password } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    fireEvent.click(await screen.findByRole("button", { name: "创建并登录" }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert")).toHaveTextContent(password === "short" ? "密码至少需要 8 个字符" : "容易被猜到");
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并登录" }));
    expect(await screen.findByText("应用已就绪")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each(["edit", "cancel"])("cancels pending creation when the user changes their intent: %s", async (action) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/auth/config")) return authConfig();
      if (String(input).endsWith("/auth/login")) return new Response(JSON.stringify({ detail: "该邮箱尚未注册" }), { status: 404 });
      throw new Error(`Unexpected request: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "new@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await screen.findByRole("button", { name: "创建并登录" });
    if (action === "edit") fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "other@example.com" } });
    else fireEvent.click(screen.getByRole("button", { name: "返回登录" }));
    expect(screen.queryByText(/该邮箱尚未注册。确认邮箱无误后/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "登录" })).toBeInTheDocument();
    expect(screen.getByLabelText("密码")).toHaveAttribute("autocomplete", "current-password");
    if (action === "cancel") expect(screen.getByLabelText("密码")).toHaveValue("");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns to login if another request registered the email before confirmation", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith("/auth/config")) return authConfig();
      if (path.endsWith("/auth/login")) return new Response(JSON.stringify({ detail: "该邮箱尚未注册" }), { status: 404 });
      if (path.endsWith("/auth/register")) return new Response(JSON.stringify({ detail: "该邮箱已注册，请直接登录" }), { status: 409 });
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "new@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    fireEvent.click(await screen.findByRole("button", { name: "创建并登录" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("该邮箱已注册，请直接登录。");
    expect(screen.queryByRole("button", { name: "创建并登录" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "登录" })).toBeInTheDocument();
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    [false, "该邮箱尚未注册"],
    [true, "Not Found"]
  ])("does not offer creation for closed registration or unrelated 404 errors", async (registrationOpen, detail) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/auth/config")
      ? new Response(JSON.stringify({ enabled: true, setup_required: false, registration_open: registrationOpen }), { status: 200 })
      : new Response(JSON.stringify({ detail }), { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "new@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(detail);
    expect(screen.queryByRole("button", { name: "创建并登录" })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("offers reconnect when login cannot reach the server", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/auth/config")) return authConfig();
      if (path.endsWith("/auth/login") && init?.method === "POST") throw new TypeError("Failed to fetch");
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByText("暂时无法连接登录服务，请检查连接后重试。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新连接" })).toBeInTheDocument();
  });

  it("validates the registration email while typing and clears errors when corrected", async () => {
    const fetchMock = vi.fn(async () => authConfig(true));
    vi.stubGlobal("fetch", fetchMock);

    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    const email = await screen.findByLabelText("邮箱");
    expect(screen.queryByText("请输入邮箱")).not.toBeInTheDocument();
    expect(email).toHaveAttribute("aria-invalid", "false");

    for (const value of ["name", "name@", "name@example", "name @example.com"]) {
      fireEvent.change(email, { target: { value } });
      expect(screen.getByText("请输入有效的邮箱地址")).toBeInTheDocument();
      expect(email).toHaveAttribute("aria-invalid", "true");
      expect(email).toHaveAccessibleDescription("请输入有效的邮箱地址");
    }

    fireEvent.change(email, { target: { value: " name@example.com " } });
    expect(screen.queryByText("请输入有效的邮箱地址")).not.toBeInTheDocument();
    expect(email).toHaveAttribute("aria-invalid", "false");
    expect(email).not.toHaveAttribute("aria-describedby");

    fireEvent.change(email, { target: { value: "" } });
    expect(screen.getByText("请输入邮箱")).toBeInTheDocument();
    expect(email).toHaveAttribute("aria-invalid", "true");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("clears registration format errors after selecting an email suggestion", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => authConfig(true)));
    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    const email = await screen.findByLabelText("邮箱");
    // Reproduce user focus before typing, as in AuthEmailInput.test.tsx.
    act(() => email.focus());
    expect(email).toHaveFocus();
    fireEvent.click(email);
    fireEvent.input(email, { target: { value: "reader@q" }, inputType: "insertText" });
    expect(screen.getByText("请输入有效的邮箱地址")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("option", { name: "reader@qq.com" }));
    expect(email).toHaveValue("reader@qq.com");
    expect(email).toHaveAttribute("aria-invalid", "false");
    expect(screen.queryByText("请输入有效的邮箱地址")).not.toBeInTheDocument();
  });

  it("allows legacy login names and validates existing input when switching to registration", async () => {
    const fetchMock = vi.fn(async () => authConfig());
    vi.stubGlobal("fetch", fetchMock);

    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    const email = await screen.findByLabelText("邮箱");
    fireEvent.change(email, { target: { value: "legacy-owner" } });
    expect(email).toHaveAttribute("aria-invalid", "false");
    expect(screen.queryByText("请输入有效的邮箱地址")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "切换到注册" }));
    expect(screen.getByText("请输入有效的邮箱地址")).toBeInTheDocument();
    expect(email).toHaveAttribute("aria-invalid", "true");

    fireEvent.click(screen.getByRole("button", { name: "切换到登录" }));
    expect(email).toHaveValue("legacy-owner");
    expect(email).toHaveAttribute("aria-invalid", "false");
    expect(screen.queryByText("请输入有效的邮箱地址")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("validates registration fields before sending credentials", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/auth/config")) return authConfig();
      throw new Error(`Unexpected request: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.click(screen.getByRole("button", { name: "切换到注册" }));
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "invalid" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "short" } });
    fireEvent.click(screen.getByRole("button", { name: "创建账号" }));

    expect(await screen.findByText("请输入有效的邮箱地址")).toBeInTheDocument();
    expect(screen.getByText("密码至少需要 8 个字符")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives live password guidance and rejects weak passwords before registration", async () => {
    const fetchMock = vi.fn(async () => authConfig(true));
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    const email = await screen.findByLabelText("邮箱");
    const password = screen.getByLabelText("密码");
    expect(password).toHaveAttribute("placeholder", "设置登录密码");
    expect(password).not.toHaveAttribute("maxlength");
    expect(screen.getByText("8–128 个字符，建议使用较长的密码或短语")).toBeInTheDocument();
    fireEvent.change(email, { target: { value: "reader@example.com" } });
    fireEvent.change(password, { target: { value: "short" } });
    expect(screen.getByRole("status")).toHaveTextContent("还需 3 个字符");
    fireEvent.change(password, { target: { value: "passwordpassword" } });
    expect(screen.getByRole("status")).toHaveTextContent("容易被猜到");
    fireEvent.change(screen.getByLabelText("确认密码"), { target: { value: "passwordpassword" } });
    fireEvent.click(screen.getByRole("button", { name: "创建账号" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.change(password, { target: { value: "a long memorable phrase" } });
    expect(screen.getByRole("status")).toHaveTextContent("符合密码要求");
    expect(password).toHaveAttribute("aria-invalid", "false");
    fireEvent.change(password, { target: { value: "x".repeat(129) } });
    expect(password).toHaveValue("x".repeat(129));
    expect(screen.getByRole("status")).toHaveTextContent("密码不能超过 128 个字符");
  });

  it("lets a visitor create another local account", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/auth/config")) return authConfig();
      if (path.endsWith("/auth/register") && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({ email: "new@example.com", password: "rkt9876543!" });
        return new Response(JSON.stringify({ access_token: "new-token", user: { email: "new@example.com" } }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AuthGate apiBase="https://app.example.com">{(_token, _logout, user) => <div>已进入 {user.email}</div>}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.click(screen.getByRole("button", { name: "切换到注册" }));
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "new@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "rkt9876543!" } });
    fireEvent.change(screen.getByLabelText("确认密码"), { target: { value: "rkt9876543!" } });
    fireEvent.click(screen.getByRole("button", { name: "创建账号" }));

    expect(await screen.findByText("已进入 new@example.com")).toBeInTheDocument();
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBe("new-token");
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
  });

  it("respects reduced motion on the decorative background", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/auth/config")) return authConfig();
      throw new Error(`Unexpected request: ${String(input)}`);
    }));
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-motion") && query.includes("reduce"),
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false
    }));
    const raf = vi.fn();
    vi.stubGlobal("requestAnimationFrame", raf);

    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    const gate = screen.getByRole("main");
    expect(gate.querySelector(".auth-grid")).toBeNull();
    fireEvent.pointerMove(gate, { clientX: 200, clientY: 400 });
    expect(gate.style.getPropertyValue("--cell-x")).toBe("");
    expect(raf).not.toHaveBeenCalled();
  });
});

describe("account session lifecycle", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function mockAuth(extra?: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const response = extra?.(path, init);
      if (response) return response;
      if (path.endsWith("/auth/config")) return authConfig();
      if (path.endsWith("/auth/me")) return new Response(JSON.stringify({ user: { email: "owner@example.com" } }));
      if (path.endsWith("/auth/login")) return new Response(JSON.stringify({ access_token: "new-token", user: { email: "owner@example.com" } }));
      if (path.endsWith("/auth/logout")) return new Response(null, { status: 204 });
      throw new Error(`Unexpected request ${path}`);
    });
  }

  it("stores a login only in session storage and preserves normalized email", async () => {
    const fetchMock = mockAuth((path, init) => {
      if (path.endsWith("/auth/login")) {
        expect(JSON.parse(String(init?.body))).toEqual({ email: "owner@example.com", password: "old" });
      }
      return undefined;
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase="https://app.example.com">{() => <div>账户已就绪</div>}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "  OWNER@Example.com  " } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "old" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await screen.findByText("账户已就绪");
    // Regression: a token left in localStorage would survive the tab and stay readable by XSS.
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBe("new-token");
  });

  it("purges a token persisted by an older build instead of restoring that login", async () => {
    window.localStorage.setItem("tuantuan-auth-token", "persisted-token");
    vi.stubGlobal("fetch", mockAuth());
    render(<AuthGate apiBase="https://app.example.com">{() => <div>账户已就绪</div>}</AuthGate>);
    expect(await screen.findByLabelText("邮箱")).toBeInTheDocument();
    expect(screen.queryByText("账户已就绪")).not.toBeInTheDocument();
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
  });

  it("revokes the session before clearing the saved login", async () => {
    window.sessionStorage.setItem("tuantuan-auth-token", "saved-token");
    let finishLogout: (response: Response) => void = () => undefined;
    const fetchMock = mockAuth((path, init) => {
      if (path.endsWith("/auth/logout")) {
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer saved-token");
        return new Promise<Response>((resolve) => { finishLogout = resolve; });
      }
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase="https://app.example.com">{(_token, logout) => <button onClick={logout}>退出登录</button>}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }));
    expect(await screen.findByText("正在退出登录…")).toBeInTheDocument();
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBe("saved-token");
    await act(async () => finishLogout(new Response(null, { status: 204 })));
    await screen.findByLabelText("邮箱");
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBeNull();
  });

  it("keeps the session and offers retry when logout fails", async () => {
    window.sessionStorage.setItem("tuantuan-auth-token", "saved-token");
    let attempts = 0;
    vi.stubGlobal("fetch", mockAuth((path) => {
      if (path.endsWith("/auth/logout") && ++attempts === 1) return Promise.reject(new TypeError("Failed to fetch"));
    }));
    render(<AuthGate apiBase="https://app.example.com">{(_token, logout) => <button onClick={logout}>退出登录</button>}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }));
    await screen.findByText("退出未完成，请重新连接后重试。");
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBe("saved-token");
    fireEvent.click(screen.getByRole("button", { name: "重试退出" }));
    await screen.findByLabelText("邮箱");
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBeNull();
  });

  it("returns to login when a protected request rejects the session", async () => {
    const { createApiClient } = await import("../api/client");
    window.sessionStorage.setItem("tuantuan-auth-token", "saved-token");
    vi.stubGlobal("fetch", mockAuth((path) => path.endsWith("/library") ? new Response('{"detail":"登录失效"}', { status: 401 }) : undefined));
    render(<AuthGate apiBase="https://app.example.com">{(token) => <button onClick={() => { void createApiClient("https://app.example.com", token)("/library").catch(() => undefined); }}>加载资料</button>}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "加载资料" }));
    await screen.findByLabelText("邮箱");
    expect(screen.getByRole("status")).toHaveTextContent("登录状态已失效，请重新登录");
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBeNull();
  });

  it("ignores a late 401 belonging to a replaced session", async () => {
    const { SESSION_EXPIRED_EVENT } = await import("../api/client");
    window.sessionStorage.setItem("tuantuan-auth-token", "saved-token");
    vi.stubGlobal("fetch", mockAuth());
    render(<AuthGate apiBase="https://app.example.com">{(token, _logout, user, update) => <button onClick={() => update("fresh-token", user)}>{token}</button>}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "saved-token" }));
    await screen.findByRole("button", { name: "fresh-token" });
    act(() => window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { detail: { token: "saved-token" } })));
    expect(screen.getByRole("button", { name: "fresh-token" })).toBeInTheDocument();
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBe("fresh-token");
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
  });

  it("synchronizes logout across browser tabs in the same session", async () => {
    window.sessionStorage.setItem("tuantuan-auth-token", "saved-token");
    vi.stubGlobal("fetch", mockAuth());
    render(<AuthGate apiBase="https://app.example.com">{() => <div>账户已就绪</div>}</AuthGate>);
    await screen.findByText("账户已就绪");
    act(() => {
      window.sessionStorage.removeItem("tuantuan-auth-token");
      window.dispatchEvent(new StorageEvent("storage", { key: tokenStorageKey, newValue: null }));
    });
    await screen.findByLabelText("邮箱");
    expect(screen.getByRole("status")).toHaveTextContent("账户已在其他窗口退出");
  });

  it("retries session restoration through repeated identical network errors", async () => {
    window.sessionStorage.setItem("tuantuan-auth-token", "saved-token");
    let attempts = 0;
    const fetchMock = mockAuth((path) => {
      if (path.endsWith("/auth/me") && ++attempts < 3) return Promise.reject(new TypeError("Failed to fetch"));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase="https://app.example.com">{() => <div>账户已就绪</div>}</AuthGate>);
    await screen.findByRole("alert");
    vi.useFakeTimers();
    // Trigger a retry so its backoff timer is managed by the test clock.
    fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(attempts).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByText("账户已就绪")).toBeInTheDocument();
    expect(attempts).toBe(3);
  });

  it("offers direct login after duplicate registration and clears password on mode change", async () => {
    vi.stubGlobal("fetch", mockAuth((path) => path.endsWith("/auth/register") ? new Response('{"detail":"该邮箱已注册"}', { status: 409 }) : undefined));
    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.click(screen.getByRole("button", { name: "切换到注册" }));
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.change(screen.getByLabelText("确认密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "创建账号" }));
    fireEvent.click(await screen.findByRole("button", { name: "去登录" }));
    expect(screen.getByLabelText("邮箱")).toHaveValue("owner@example.com");
    expect(screen.getByLabelText("密码")).toHaveValue("");
    expect(screen.queryByLabelText("确认密码")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "欢迎登录" })).toBeInTheDocument();
  });

  it("does not expose registration when the server closes it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"enabled":true,"setup_required":false,"registration_open":false}')));
    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    expect(screen.queryByRole("button", { name: "切换到注册" })).not.toBeInTheDocument();
  });

  it("rejects malformed successful login data without saving an undefined token", async () => {
    vi.stubGlobal("fetch", mockAuth((path) => path.endsWith("/auth/login") ? new Response('{"user":{"email":"owner@example.com"}}') : undefined));
    render(<AuthGate apiBase="https://app.example.com">{() => <div>账户已就绪</div>}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await screen.findByText("登录服务返回了无效数据，请重试");
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
    expect(screen.queryByText("账户已就绪")).not.toBeInTheDocument();
  });

  it("blocks resubmission until Retry-After has elapsed", async () => {
    vi.stubGlobal("fetch", mockAuth((path) => path.endsWith("/auth/login") ? new Response('{"detail":"登录失败次数过多"}', { status: 429, headers: { "Retry-After": "2" } }) : undefined));
    render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    vi.useFakeTimers();
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole("button", { name: "2 秒后重试" })).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByRole("button", { name: "登录" })).toBeEnabled();
  });

  it("expires an active login at the token deadline", async () => {
    const expiry = Math.floor(Date.now() / 1000) + 10;
    const token = `${btoa(JSON.stringify({ exp: expiry }))}.signature`;
    window.sessionStorage.setItem("tuantuan-auth-token", token);
    vi.stubGlobal("fetch", mockAuth());
    vi.useFakeTimers();
    await act(async () => { render(<AuthGate apiBase="https://app.example.com">{() => <div>账户已就绪</div>}</AuthGate>); });
    expect(screen.getByText("账户已就绪")).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByLabelText("邮箱")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("登录已到期");
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBeNull();
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
  });
});

describe("restricted storage and request cancellation", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("allows an in-memory login when browser storage is unavailable", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("Blocked", "SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Blocked", "SecurityError"); });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new DOMException("Blocked", "SecurityError"); });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/auth/config") ? authConfig() : new Response('{"access_token":"memory-token","user":{"email":"owner@example.com"}}')));
    render(<AuthGate apiBase="https://app.example.com">{() => <div>账户已就绪</div>}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByText("账户已就绪")).toBeInTheDocument();
  });

  it("does not save a login response that arrives after unmount", async () => {
    let resolveLogin: (response: Response) => void = () => undefined;
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/auth/config")) return authConfig();
      signal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => { resolveLogin = resolve; });
    }));
    const rendered = render(<AuthGate apiBase="https://app.example.com">{() => null}</AuthGate>);
    await screen.findByLabelText("邮箱");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    rendered.unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => resolveLogin(new Response('{"access_token":"late-token","user":{"email":"owner@example.com"}}')));
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
  });
});

it("does not adopt a legacy persisted login written by another tab and purges it", async () => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/auth/config") ? authConfig() : new Response('{"user":{"email":"owner@example.com"}}')));
  const rendered = render(<AuthGate apiBase="https://app.example.com">{() => <div>同步登录成功</div>}</AuthGate>);
  try {
    await screen.findByLabelText("邮箱");
    act(() => {
      window.localStorage.setItem("tuantuan-auth-token", "other-tab-token");
      window.dispatchEvent(new StorageEvent("storage", { key: tokenStorageKey, newValue: "other-tab-token" }));
    });
    expect(screen.queryByText("同步登录成功")).not.toBeInTheDocument();
    expect(screen.getByLabelText("邮箱")).toBeInTheDocument();
    expect(window.localStorage.getItem("tuantuan-auth-token")).toBeNull();
    expect(window.sessionStorage.getItem("tuantuan-auth-token")).toBeNull();
  } finally {
    rendered.unmount();
    window.localStorage.clear();
    vi.unstubAllGlobals();
  }
});

describe("AuthGate upgrade flows", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
    window.sessionStorage.clear();
    window.localStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("defaults to password login even in hosted mode and supports 6-digit OTP login with remember_me", async () => {
    const fetchMock = noCookieOnRestore(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") {
        return Response.json({
          enabled: true,
          setup_required: false,
          registration_open: true,
          email_otp_available: true,
          deployment_mode: "hosted",
        });
      }
      if (path === "/auth/email-otp/login/request") return Response.json({ ok: true });
      if (path === "/auth/email-otp/login/verify") {
        expect(JSON.parse(String(init?.body))).toEqual({
          email: "hosted@example.com",
          code: "654321",
          remember_me: true,
        });
        return cookieSession("hosted-session", { email: "hosted@example.com", display_name: "托管用户" });
      }
      throw new Error(`Unexpected ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{(token) => <div>{token}</div>}</AuthGate>);
    expect(await screen.findByLabelText("密码")).toBeInTheDocument();
    expect(screen.getByLabelText("保持登录")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "使用邮箱验证码登录" }));
    expect(await screen.findByRole("button", { name: "获取验证码" })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("保持登录"));
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "hosted@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
    const code = await screen.findByRole("textbox", { name: "邮箱验证码" });
    fireEvent.change(code, { target: { value: "65 43 21" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByText("cookie:hosted-session")).toBeInTheDocument();
  });

  it("supports self-service email password reset and admin reset token flow", async () => {
    const fetchMock = noCookieOnRestore(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") {
        return Response.json({ enabled: true, setup_required: false, email_otp_available: true });
      }
      if (path === "/auth/password-reset/request") {
        expect(JSON.parse(String(init?.body))).toEqual({ email: "owner@example.com" });
        return Response.json({ ok: true });
      }
      if (path === "/auth/password-reset/confirm") {
        expect(JSON.parse(String(init?.body))).toEqual({
          email: "owner@example.com",
          code: "112233",
          new_password: "a-new-strong-password",
        });
        return Response.json({ ok: true });
      }
      if (path === "/auth/password-reset/token") {
        expect(JSON.parse(String(init?.body))).toEqual({
          token: "admin-reset-token-1",
          new_password: "a-token-strong-password",
        });
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);

    fireEvent.click(await screen.findByRole("button", { name: "忘记密码？" }));
    expect(screen.getByRole("heading", { name: "重置登录密码" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "获取重置验证码" }));
    const resetCode = await screen.findByRole("textbox", { name: "重置验证码" });
    fireEvent.change(resetCode, { target: { value: "112233" } });
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "a-new-strong-password" } });
    fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value: "a-new-strong-password" } });
    fireEvent.click(screen.getByRole("button", { name: "确认重置密码" }));
    expect(await screen.findByText("密码已重置，请使用新密码登录。")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "忘记密码？" }));
    fireEvent.click(screen.getByRole("button", { name: "使用管理员重置口令" }));
    fireEvent.change(screen.getByLabelText("重置口令"), { target: { value: "admin-reset-token-1" } });
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "a-token-strong-password" } });
    fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value: "a-token-strong-password" } });
    fireEvent.click(screen.getByRole("button", { name: "确认重置密码" }));
    expect(await screen.findByText("密码已重置，请使用新密码登录。")).toBeInTheDocument();
  });

  it("requires privacy policy consent and invite code in hosted invite-only registration, and shows onboarding", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/me" && (!init?.method || init.method === "GET")) {
        return missingCookie();
      }
      if (path === "/auth/config") {
        return Response.json({
          enabled: true,
          setup_required: false,
          registration_open: true,
          deployment_mode: "hosted",
          invite_only: true,
        });
      }
      if (path === "/auth/register") {
        expect(JSON.parse(String(init?.body))).toEqual({
          email: "newuser@example.com",
          password: "a-very-strong-password",
          invite_code: "TT-ABCDE-12345",
        });
        return cookieSession("reg-session", { email: "newuser@example.com" });
      }
      if (path === "/auth/me" && init?.method === "PATCH") {
        return Response.json({ user: { email: "newuser@example.com", display_name: "新同学" } });
      }
      throw new Error(`Unexpected ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{(token, _out, user) => <div>{token}:{user.display_name || "none"}</div>}</AuthGate>);

    fireEvent.click(await screen.findByRole("button", { name: "切换到注册" }));
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "newuser@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-very-strong-password" } });
    fireEvent.change(screen.getByLabelText("确认密码"), { target: { value: "a-very-strong-password" } });
    fireEvent.click(screen.getByRole("button", { name: "创建账号" }));
    expect(await screen.findByText("请输入邀请码")).toBeInTheDocument();
    expect(screen.getByText("请先阅读并同意隐私政策")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("邀请码"), { target: { value: "TT-ABCDE-12345" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "创建账号" }));

    const welcome = await screen.findByRole("heading", { name: "欢迎加入 TuanTuan" });
    expect(within(welcome).getByRole("img", { name: "TuanTuan" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("昵称"), { target: { value: "新同学" } });
    fireEvent.click(screen.getByRole("button", { name: "完成并开始" }));
    expect(await screen.findByText("cookie:reg-session:新同学")).toBeInTheDocument();
  });

  it("lets a password-signed-in user enable email OTP from the enrollment banner", async () => {
    const fetchMock = noCookieOnRestore(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return Response.json({ setup_required: false, email_otp_available: true });
      if (path === "/auth/login") {
        return Response.json({
          session_id: "pw-session",
          expires_at: Math.floor(Date.now() / 1000) + 60,
          user: { email: "owner@example.com" },
          email_otp_enrollment_ticket: "ticket-xyz",
        });
      }
      if (path === "/auth/email-otp/enable/request") {
        expect(JSON.parse(String(init?.body))).toEqual({ enrollment_ticket: "ticket-xyz" });
        return Response.json({ ok: true });
      }
      if (path === "/auth/email-otp/enable/confirm") {
        expect(JSON.parse(String(init?.body))).toEqual({ code: "123456" });
        return Response.json({ enabled: true });
      }
      throw new Error(`Unexpected ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{(_t, _l, user) => <div>{user.email_verified ? "已验证" : "未验证"}</div>}</AuthGate>);

    fireEvent.change(await screen.findByLabelText("邮箱"), { target: { value: "owner@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "a-long-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByText("未验证")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "一键开通" }));
    const codeInput = await screen.findByLabelText(/输入发往/);
    fireEvent.change(codeInput, { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "确认开通" }));
    expect(await screen.findByText("已验证")).toBeInTheDocument();
  });

  it("strips reset token from URL hash immediately on mount", async () => {
    window.history.replaceState(null, "", "/#/reset-password?token=secret-tok-1");
    vi.stubGlobal("fetch", noCookieOnRestore(() => authConfig()));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);

    const tokenInput = await screen.findByLabelText("重置口令");
    expect(tokenInput).toHaveValue("secret-tok-1");
    expect(window.location.hash).not.toContain("secret-tok-1");
  });

  it("hides QQ new-account creation when registration is closed", async () => {
    window.history.replaceState(null, "", "/?qq_auth=login");
    vi.stubGlobal("fetch", noCookieOnRestore(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/qq/finish") {
        return Response.json({ confirmation: "qq-conf-1", nickname: "企鹅" });
      }
      if (path === "/auth/config") {
        return Response.json({ enabled: true, setup_required: false, registration_open: false, qq_enabled: true });
      }
      throw new Error(`Unexpected ${path}`);
    }));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);

    expect(await screen.findByText(/当前已关闭新用户注册/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "创建新账号" })).not.toBeInTheDocument();
  });

  it("chunks persistent 30-day session timers without 32-bit setTimeout overflow", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/me") {
        return new Response(
          JSON.stringify({
            session_id: "sess-30d",
            expires_at: Math.floor(Date.now() / 1000) + 30 * 86_400,
            user: { email: "owner@example.com" },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Tuantuan-Session-Persistent": "1",
            },
          },
        );
      }
      throw new Error(`Unexpected ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{() => <div>logged-in</div>}</AuthGate>);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByText("logged-in")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByText("logged-in")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("auto-submits 6-digit email OTP after brief confirmation delay", async () => {
    const verifyCalls: string[] = [];
    const user = { id: 101, email: "auto@example.com" };
    vi.stubGlobal("fetch", noCookieOnRestore((input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return Response.json({ setup_required: false, email_otp_available: true });
      if (path === "/auth/email-otp/login/request") return Response.json({ ok: true });
      if (path === "/auth/email-otp/login/verify") {
        const body = JSON.parse(String(init?.body));
        verifyCalls.push(body.code);
        return cookieSession("auto-otp-session", user);
      }
      throw new Error(`Unexpected ${path}`);
    }));
    render(<AuthGate apiBase={window.location.origin}>{(token) => <div>{token}</div>}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "使用邮箱验证码登录" }));
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "auto@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
    const codeInput = await screen.findByRole("textbox", { name: "邮箱验证码" });

    fireEvent.change(codeInput, { target: { value: "654321" } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });

    expect(await screen.findByText("cookie:auto-otp-session")).toBeInTheDocument();
    expect(verifyCalls).toEqual(["654321"]);
  });

  it("updates visual password strength meter across weak, medium, and strong passwords", async () => {
    vi.stubGlobal("fetch", noCookieOnRestore((input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return Response.json({ enabled: true, setup_required: false, registration_open: true });
      throw new Error(`Unexpected ${path}`);
    }));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "切换到注册" }));
    const passwordInput = screen.getByLabelText("密码");

    expect(document.querySelector(".password-strength-row")).toBeNull();

    fireEvent.change(passwordInput, { target: { value: "short" } });
    expect(document.querySelector(".password-strength-row")).toHaveAttribute("data-strength", "weak");
    expect(screen.getByText("强度：弱")).toBeInTheDocument();

    fireEvent.change(passwordInput, { target: { value: "alpha-bravo" } });
    expect(document.querySelector(".password-strength-row")).toHaveAttribute("data-strength", "medium");
    expect(screen.getByText("强度：中")).toBeInTheDocument();

    fireEvent.change(passwordInput, { target: { value: "StrongPass123!" } });
    expect(document.querySelector(".password-strength-row")).toHaveAttribute("data-strength", "strong");
    expect(screen.getByText("强度：强")).toBeInTheDocument();
  });

  it("shows and clears the CapsLock hint on password keyboard events and blur", async () => {
    vi.stubGlobal("fetch", noCookieOnRestore((input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return Response.json({ enabled: true, setup_required: false });
      throw new Error(`Unexpected ${path}`);
    }));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    const passwordInput = await screen.findByLabelText("密码");

    expect(screen.queryByText("已开启大写锁定")).not.toBeInTheDocument();
    fireEvent.keyDown(passwordInput, { key: "A", modifierCapsLock: true });
    expect(screen.getByText("已开启大写锁定")).toBeInTheDocument();

    fireEvent.keyUp(passwordInput, { key: "CapsLock", modifierCapsLock: false });
    expect(screen.queryByText("已开启大写锁定")).not.toBeInTheDocument();

    fireEvent.keyDown(passwordInput, { key: "A", modifierCapsLock: true });
    expect(screen.getByText("已开启大写锁定")).toBeInTheDocument();
    fireEvent.blur(passwordInput);
    expect(screen.queryByText("已开启大写锁定")).not.toBeInTheDocument();
  });

  it("suggests one-click domain typo correction without auto-submitting", async () => {
    const fetchMock = noCookieOnRestore((input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return Response.json({ enabled: true, setup_required: false, registration_open: true });
      throw new Error(`Unexpected ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    const emailInput = await screen.findByLabelText("邮箱");

    fireEvent.change(emailInput, { target: { value: "reader@gamil.com" } });
    const suggestionBtn = screen.getByRole("button", { name: "reader@gmail.com" });
    expect(suggestionBtn).toBeInTheDocument();

    fireEvent.click(suggestionBtn);
    expect(emailInput).toHaveValue("reader@gmail.com");
    expect(screen.queryByRole("button", { name: "reader@gmail.com" })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows confirmation match check only when password meets policy and both fields match", async () => {
    vi.stubGlobal("fetch", noCookieOnRestore((input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") return Response.json({ enabled: true, setup_required: false, registration_open: true });
      throw new Error(`Unexpected ${path}`);
    }));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    fireEvent.click(await screen.findByRole("button", { name: "切换到注册" }));
    const passwordInput = screen.getByLabelText("密码");
    const confirmInput = screen.getByLabelText("确认密码");

    fireEvent.change(passwordInput, { target: { value: "short" } });
    fireEvent.change(confirmInput, { target: { value: "short" } });
    expect(screen.queryByLabelText("两次输入的密码一致")).not.toBeInTheDocument();

    fireEvent.change(passwordInput, { target: { value: "StrongPass123!" } });
    fireEvent.change(confirmInput, { target: { value: "StrongPass123!" } });
    expect(screen.getByLabelText("两次输入的密码一致")).toBeInTheDocument();

    fireEvent.change(confirmInput, { target: { value: "StrongPass123" } });
    expect(screen.queryByLabelText("两次输入的密码一致")).not.toBeInTheDocument();
  });

  it("requires graphical captcha modal before requesting email otp and supports refresh + retry", async () => {
    let captchaCount = 0;
    let requestAttempt = 0;
    const fetchMock = noCookieOnRestore(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") {
        return Response.json({
          enabled: true,
          setup_required: false,
          email_otp_available: true,
          email_otp_captcha_required: true,
          deployment_mode: "hosted",
        });
      }
      if (path === "/auth/captcha") {
        captchaCount += 1;
        return Response.json({
          captcha_id: `cap-${captchaCount}`,
          image: `data:image/svg+xml;base64,${btoa(`<svg>${captchaCount}</svg>`)}`,
          expires_in: 180,
        });
      }
      if (path === "/auth/email-otp/login/request") {
        requestAttempt += 1;
        const body = JSON.parse(String(init?.body));
        if (requestAttempt === 1) {
          expect(body).toEqual({
            email: "captcha@example.com",
            captcha_id: "cap-2",
            captcha_code: "WRNG",
          });
          return new Response(JSON.stringify({ detail: "图形验证码错误或已过期，请刷新后重试" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        expect(body).toEqual({
          email: "captcha@example.com",
          captcha_id: "cap-3",
          captcha_code: "OK99",
        });
        return Response.json({ ok: true });
      }
      if (path === "/auth/email-otp/login/verify") {
        expect(JSON.parse(String(init?.body))).toEqual({
          email: "captcha@example.com",
          code: "123456",
        });
        return cookieSession("captcha-otp-session", { email: "captcha@example.com" });
      }
      throw new Error(`Unexpected ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{(token) => <div>{token}</div>}</AuthGate>);

    fireEvent.click(await screen.findByRole("button", { name: "使用邮箱验证码登录" }));
    const sendButton = await screen.findByRole("button", { name: "获取验证码" });
    const emailInput = screen.getByLabelText("邮箱");

    fireEvent.change(emailInput, { target: { value: "not-an-email" } });
    fireEvent.click(sendButton);
    expect(screen.queryByRole("dialog", { name: "请完成图形验证" })).not.toBeInTheDocument();
    expect(captchaCount).toBe(0);

    fireEvent.change(emailInput, { target: { value: "captcha@example.com" } });
    fireEvent.click(sendButton);

    const dialog = await screen.findByRole("dialog", { name: "请完成图形验证" });
    expect(dialog).toBeInTheDocument();
    await waitFor(() => expect(screen.getByAltText("图形验证码")).toHaveAttribute("src", expect.stringContaining(btoa("<svg>1</svg>"))));
    expect(requestAttempt).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: /看不清，换一张/ }));
    await waitFor(() => expect(screen.getByAltText("图形验证码")).toHaveAttribute("src", expect.stringContaining(btoa("<svg>2</svg>"))));

    fireEvent.change(screen.getByLabelText("图形验证码"), { target: { value: "wrng" } });
    fireEvent.click(screen.getByRole("button", { name: "确认发送" }));

    expect(await screen.findByText("图形验证码错误或已过期，请刷新后重试")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "请完成图形验证" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByAltText("图形验证码")).toHaveAttribute("src", expect.stringContaining(btoa("<svg>3</svg>"))));

    fireEvent.change(screen.getByLabelText("图形验证码"), { target: { value: "ok99" } });
    fireEvent.click(screen.getByRole("button", { name: "确认发送" }));

    const otpDialog = await screen.findByRole("dialog", { name: "输入邮箱验证码" });
    expect(otpDialog).toBeInTheDocument();
    expect(otpDialog).toHaveTextContent("captcha@example.com");
    const otpInput = within(otpDialog).getByRole("textbox", { name: "邮箱验证码" });
    expect(otpInput).toBeInTheDocument();
    expect(requestAttempt).toBe(2);

    fireEvent.change(otpInput, { target: { value: "123456" } });
    fireEvent.click(within(otpDialog).getByRole("button", { name: "登录" }));
    expect(await screen.findByText("cookie:captcha-otp-session")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("reopens otp modal without resending and returns from resend captcha cancel to otp modal", async () => {
    let requestAttempt = 0;
    const fetchMock = noCookieOnRestore(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") {
        return Response.json({
          enabled: true,
          setup_required: false,
          email_otp_available: true,
          email_otp_captcha_required: true,
        });
      }
      if (path === "/auth/captcha") {
        return Response.json({
          captcha_id: "cap-reopen",
          image: `data:image/svg+xml;base64,${btoa("<svg>reopen</svg>")}`,
          expires_in: 180,
        });
      }
      if (path === "/auth/email-otp/login/request") {
        requestAttempt += 1;
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);

    fireEvent.click(await screen.findByRole("button", { name: "使用邮箱验证码登录" }));
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "modal@example.com" } });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const captchaDialog = screen.getByRole("dialog", { name: "请完成图形验证" });
    fireEvent.change(within(captchaDialog).getByLabelText("图形验证码"), { target: { value: "ABCD" } });
    fireEvent.click(within(captchaDialog).getByRole("button", { name: "确认发送" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const otpDialog = screen.getByRole("dialog", { name: "输入邮箱验证码" });
    expect(otpDialog).toBeInTheDocument();
    expect(requestAttempt).toBe(1);

    fireEvent.click(within(otpDialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("邮箱验证码")).not.toBeInTheDocument();

    const reopenButton = screen.getByRole("button", { name: "输入邮箱验证码" });
    fireEvent.click(reopenButton);
    expect(screen.getByRole("dialog", { name: "输入邮箱验证码" })).toBeInTheDocument();
    expect(requestAttempt).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    const resendButton = screen.getByRole("button", { name: "重新发送验证码" });
    fireEvent.click(resendButton);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const resendCaptchaDialog = screen.getByRole("dialog", { name: "请完成图形验证" });
    fireEvent.click(within(resendCaptchaDialog).getByRole("button", { name: "取消" }));
    expect(screen.getByRole("dialog", { name: "输入邮箱验证码" })).toBeInTheDocument();
  });

  it("closes captcha modal on escape without sending email otp", async () => {
    let requestAttempt = 0;
    const fetchMock = noCookieOnRestore(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") {
        return Response.json({
          enabled: true,
          setup_required: false,
          email_otp_available: true,
          email_otp_captcha_required: true,
        });
      }
      if (path === "/auth/captcha") {
        return Response.json({
          captcha_id: "cap-esc",
          image: `data:image/svg+xml;base64,${btoa("<svg>esc</svg>")}`,
          expires_in: 180,
        });
      }
      if (path === "/auth/email-otp/login/request") {
        requestAttempt += 1;
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);

    fireEvent.click(await screen.findByRole("button", { name: "使用邮箱验证码登录" }));
    const sendButton = await screen.findByRole("button", { name: "获取验证码" });
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "escape@example.com" } });
    fireEvent.click(sendButton);

    await screen.findByRole("dialog", { name: "请完成图形验证" });
    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "请完成图形验证" })).not.toBeInTheDocument());
    expect(requestAttempt).toBe(0);
  });

  it("hides QQ login entry when setup_required is true", async () => {
    vi.stubGlobal("fetch", noCookieOnRestore(() => Response.json({
      enabled: true, setup_required: true, registration_open: true, qq_enabled: true,
    })));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    await screen.findByRole("heading", { name: "创建本地账户" });
    expect(screen.queryByRole("button", { name: /QQ/ })).not.toBeInTheDocument();
  });

  it("stops retrying immediately and displays disabled notice when /auth/me returns 403", async () => {
    let meCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/me") {
        meCalls += 1;
        return Response.json(
          { detail: "该账号已被停用，请联系管理员" },
          { status: 403, headers: { "X-Tuantuan-Account-Disabled": "1" } },
        );
      }
      if (path === "/auth/config") return authConfig();
      throw new Error(`Unexpected ${path}`);
    }));
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);
    expect(await screen.findByText("该账号已被停用，请联系管理员")).toBeInTheDocument();
    expect(screen.queryByText(/正在自动重试/)).not.toBeInTheDocument();
    expect(meCalls).toBe(1);
  });

  it("clears session and shows disabled notice when logout returns 403", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/me") return cookieSession("active-cookie", { email: "user@example.com" });
      if (path === "/auth/logout") {
        return Response.json(
          { detail: "该账号已被停用，请联系管理员" },
          { status: 403, headers: { "X-Tuantuan-Account-Disabled": "1" } },
        );
      }
      if (path === "/auth/config") return authConfig();
      throw new Error(`Unexpected ${path}`);
    }));
    render(
      <AuthGate apiBase={window.location.origin}>
        {(_token, onLogout) => <button type="button" onClick={onLogout}>退出登录</button>}
      </AuthGate>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }));
    expect(await screen.findByText("该账号已被停用，请联系管理员")).toBeInTheDocument();
  });

  it("pauses sliding session refresh while completing QQ bind return", async () => {
    window.history.replaceState(null, "", "/?qq_auth=bind#/settings/account");
    const calls: string[] = [];
    const expWithin7Days = Math.floor(Date.now() / 1000) + 3 * 86_400;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === "/auth/me") {
        return Response.json(
          { session_id: "cookie-sid-1", user: { email: "owner@example.com", qq_bound: false }, expires_at: expWithin7Days },
          { headers: { "X-Tuantuan-Session-Persistent": "1" } },
        );
      }
      if (path === "/auth/qq/finish") {
        return Response.json({ user: { email: "owner@example.com", qq_bound: true } });
      }
      if (path === "/auth/session/refresh") {
        throw new Error("Should not refresh during QQ bind completion");
      }
      return authConfig();
    }));
    render(
      <AuthGate apiBase={window.location.origin}>
        {(_token, _onLogout, user) => <span>{user.qq_bound ? "QQ已绑定" : "未绑定"}</span>}
      </AuthGate>,
    );
    expect(await screen.findByText("QQ已绑定")).toBeInTheDocument();
    expect(calls).not.toContain("/auth/session/refresh");
  });

  it("traps Tab focus in captcha dialog and closes modal on reset-password hash navigation", async () => {
    const fetchMock = noCookieOnRestore(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/config") {
        return Response.json({
          enabled: true,
          setup_required: false,
          email_otp_available: true,
          email_otp_captcha_required: true,
          deployment_mode: "hosted",
        });
      }
      if (path === "/auth/captcha") {
        return Response.json({
          captcha_id: "cap-trap",
          image: `data:image/svg+xml;base64,${btoa("<svg>trap</svg>")}`,
          expires_in: 180,
        });
      }
      throw new Error(`Unexpected ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate apiBase={window.location.origin}>{() => null}</AuthGate>);

    fireEvent.click(await screen.findByRole("button", { name: "使用邮箱验证码登录" }));
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "trap@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));

    const dialog = await screen.findByRole("dialog", { name: "请完成图形验证" });
    const closeButton = within(dialog).getByRole("button", { name: "关闭图形验证" });
    const confirmButton = within(dialog).getByRole("button", { name: "确认发送" });
    confirmButton.focus();
    fireEvent.keyDown(confirmButton, { key: "Tab" });
    expect(document.activeElement).toBe(closeButton);
    fireEvent.keyDown(closeButton, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirmButton);

    act(() => {
      window.location.hash = "#/reset-password?token=reset-tok";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "请完成图形验证" })).not.toBeInTheDocument());
  });
});
