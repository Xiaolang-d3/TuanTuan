import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountSettingsPage } from "./AccountSettingsPage";
import { cookieSessionReference, SESSION_HEADER } from "../../api/sessionHeaders";
import type { AuthUser } from "../../components/AuthGate";

const raster = vi.hoisted(() => ({ presetAvatarFile: vi.fn<(preset: { id: string }) => Promise<File>>() }));
vi.mock("./avatar-raster", () => ({ presetAvatarFile: raster.presetAvatarFile }));

const account: AuthUser = {
  id: 1,
  email: "owner@example.com",
  display_name: "",
  has_avatar: false
};

function props(overrides: Partial<Parameters<typeof AccountSettingsPage>[0]> = {}) {
  return {
    apiBase: "https://app.example.com",
    accessToken: "token-1",
    account,
    avatarUrl: null,
    onAccountChange: vi.fn(),
    onPasswordChanged: vi.fn(),
    ...overrides
  };
}

function stubAccountFetch(handler?: (input: RequestInfo | URL, init?: RequestInit) => unknown) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/auth/email-otp/status")) return Response.json({ available: false, enabled: false });
    return handler?.(input, init);
  }));
}

const openPasswordForm = () => fireEvent.click(screen.getByRole("button", { name: "修改密码" }));
const openPresets = () => fireEvent.click(screen.getByRole("button", { name: "选择预设头像" }));

describe("AccountSettingsPage", () => {
  beforeEach(() => stubAccountFetch());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    raster.presetAvatarFile.mockReset();
  });

  it("offers QQ binding for an eligible local account", async () => {
    stubAccountFetch(vi.fn(async () => new Response('{"detail":"暂时不能连接 QQ"}', { status: 503 })));
    render(<AccountSettingsPage {...props({ apiBase: window.location.origin, account: { ...account, qq_enabled: true, qq_bound: false } })} />);
    fireEvent.click(screen.getByRole("button", { name: "绑定 QQ" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("暂时不能连接 QQ");
    expect(fetch).toHaveBeenCalledWith(`${window.location.origin}/auth/qq/bind/start`, expect.objectContaining({ method: "POST" }));
  });

  it("shows QQ-only accounts without email or password settings", () => {
    render(<AccountSettingsPage {...props({ apiBase: window.location.origin, account: { ...account, email: "internal@qq.tuantuan.invalid", qq_only: true, qq_enabled: true, qq_bound: true } })} />);
    expect(screen.getByText("已绑定 QQ")).toBeInTheDocument();
    expect(screen.queryByText("internal@qq.tuantuan.invalid")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "修改密码" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "邮箱验证码登录" })).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "绑定 QQ" })).not.toBeInTheDocument();
  });

  it("keeps the mailbox visible without a password form for a code-only account", () => {
    render(<AccountSettingsPage {...props({ account: { ...account, password_enabled: false } })} />);
    expect(screen.getByText(account.email)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "修改密码" })).not.toBeInTheDocument();
  });

  it("enables email code login after confirming a code and reads the enabled state on a new visit", async () => {
    let enabled = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      expect(new Headers(init?.headers).get(SESSION_HEADER)).toBe("account-session");
      if (path === "/auth/email-otp/status") return Response.json({ available: true, enabled });
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body));
      if (path === "/auth/email-otp/enable/request") {
        if (body.current_password === "wrong-password") return Response.json({ detail: "当前密码不正确" }, { status: 400 });
        expect(body).toEqual({ current_password: "current-test-password" });
        return Response.json({ ok: true });
      }
      expect(path).toBe("/auth/email-otp/enable/confirm");
      expect(body).toEqual({ code: "012345" });
      enabled = true;
      return Response.json({ enabled });
    });
    vi.stubGlobal("fetch", fetchMock);
    const options = props({ apiBase: window.location.origin, accessToken: cookieSessionReference("account-session") });
    const { unmount } = render(<AccountSettingsPage {...options} />);
    const enableButton = await screen.findByRole("button", { name: "开通邮箱验证码登录" });
    fireEvent.click(enableButton);
    const password = screen.getByLabelText("开通所需的当前密码");
    expect(password).toHaveFocus();
    expect(password).toHaveAttribute("autocomplete", "current-password");
    fireEvent.change(password, { target: { value: "wrong-password" } });
    fireEvent.click(screen.getByRole("button", { name: "发送验证码" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("当前密码不正确");
    fireEvent.change(password, { target: { value: "current-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "发送验证码" }));
    const code = await screen.findByRole("textbox", { name: "邮箱验证码" });
    expect(code).toHaveFocus();
    expect(code).toHaveAttribute("autocomplete", "one-time-code");
    expect(screen.queryByLabelText("开通所需的当前密码")).not.toBeInTheDocument();
    fireEvent.change(code, { target: { value: "123" } });
    fireEvent.click(screen.getByRole("button", { name: "确认开通" }));
    expect(screen.getByRole("alert")).toHaveTextContent("请输入 6 位数字验证码");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fireEvent.change(code, { target: { value: "012345" } });
    fireEvent.click(screen.getByRole("button", { name: "确认开通" }));
    expect(await screen.findByText("已开通", { exact: true })).toHaveFocus();
    expect(options.onPasswordChanged).not.toHaveBeenCalled();
    unmount();
    render(<AccountSettingsPage {...options} />);
    expect(await screen.findByText("已开通", { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "开通邮箱验证码登录" })).not.toBeInTheDocument();
  });

  it("clears the verification step when the owner cancels setup", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/status")
      ? Response.json({ available: true, enabled: false })
      : Response.json({ ok: true })));
    render(<AccountSettingsPage {...props()} />);
    const enableButton = await screen.findByRole("button", { name: "开通邮箱验证码登录" });
    fireEvent.click(enableButton);
    fireEvent.change(screen.getByLabelText("开通所需的当前密码"), { target: { value: "current-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "发送验证码" }));
    fireEvent.change(await screen.findByLabelText("邮箱验证码"), { target: { value: "012345" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    const restart = screen.getByRole("button", { name: "开通邮箱验证码登录" });
    expect(restart).toHaveFocus();
    fireEvent.click(restart);
    expect(screen.getByLabelText("开通所需的当前密码")).toHaveValue("");
    expect(screen.queryByLabelText("邮箱验证码")).not.toBeInTheDocument();
  });

  it("labels each account area with the shared settings group heading", () => {
    render(<AccountSettingsPage {...props()} />);

    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["账号信息", "修改密码", "活跃设备与会话"]);
    expect(screen.getByRole("region", { name: "活跃设备与会话" })).toContainElement(screen.getByRole("button", { name: "查看活跃设备" }));
  });

  it("keeps the password form and preset avatars folded until asked, and drops typed passwords on cancel", () => {
    render(<AccountSettingsPage {...props()} />);
    expect(screen.queryByLabelText("当前密码")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "奶龙头像" })).not.toBeInTheDocument();

    openPasswordForm();
    fireEvent.change(screen.getByLabelText("当前密码"), { target: { value: "old-password" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    openPasswordForm();
    expect(screen.getByLabelText("当前密码")).toHaveValue("");

    openPresets();
    expect(screen.getByRole("group", { name: "奶龙头像" })).toBeInTheDocument();
  });

  it("keeps account identity separate from the career profile", () => {
    render(<AccountSettingsPage {...props()} />);

    expect(screen.getByText("昵称和头像保存在本机账户中，与资料库内容分开。")).toBeInTheDocument();
    expect(document.querySelector(".account-avatar-glyph")).toHaveTextContent("O");
    expect(screen.getByText("登录邮箱")).toBeInTheDocument();
    expect(screen.getByText("owner@example.com")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "登录邮箱" })).not.toBeInTheDocument();
    expect(screen.queryByText("我的求职资料")).not.toBeInTheDocument();
  });

  it("only asks to save a nickname after it changes", () => {
    render(<AccountSettingsPage {...props()} />);
    expect(screen.queryByRole("button", { name: "保存昵称" })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("昵称"), { target: { value: "小林" } });

    expect(screen.getByRole("button", { name: "保存昵称" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();
  });

  it("lets the person discard an unsaved nickname", () => {
    render(<AccountSettingsPage {...props({ account: { ...account, display_name: "小林" } })} />);
    fireEvent.change(screen.getByLabelText("昵称"), { target: { value: "小王" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    expect(screen.getByLabelText("昵称")).toHaveValue("小林");
    expect(screen.queryByRole("button", { name: "保存昵称" })).not.toBeInTheDocument();
  });

  it("saves a nickname to the signed-in account", async () => {
    const onAccountChange = vi.fn();
    const nextUser = { ...account, display_name: "小林" };
    stubAccountFetch(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://app.example.com/auth/me");
      expect(init?.method).toBe("PATCH");
      expect(JSON.parse(String(init?.body))).toEqual({ display_name: "小林" });
      return new Response(JSON.stringify({ user: nextUser }), { status: 200 });
    }));

    render(<AccountSettingsPage {...props({ onAccountChange })} />);
    fireEvent.change(screen.getByLabelText("昵称"), { target: { value: "小林" } });
    fireEvent.click(screen.getByRole("button", { name: "保存昵称" }));

    await waitFor(() => expect(onAccountChange).toHaveBeenCalledWith(nextUser));
    expect(await screen.findByText("昵称已保存")).toBeInTheDocument();
  });

  it("rejects mismatched new passwords before calling the API", () => {
    const fetchMock = vi.fn();
    stubAccountFetch(fetchMock);
    render(<AccountSettingsPage {...props()} />);
    openPasswordForm();

    fireEvent.change(screen.getByLabelText("当前密码"), { target: { value: "old-password" } });
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "a-new-test-password" } });
    fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value: "another-test-password" } });

    expect(screen.getByRole("alert")).toHaveTextContent("两次输入的新密码不一致");
    expect(screen.getByRole("button", { name: "更新密码" })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the session after a successful password change", async () => {
    const onPasswordChanged = vi.fn();
    const nextUser = { ...account, display_name: "小林" };
    stubAccountFetch(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://app.example.com/auth/me/password");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ current_password: "old-password", new_password: "rkt9876543!" });
      return new Response(JSON.stringify({ access_token: "token-2", user: nextUser }), { status: 200 });
    }));

    render(<AccountSettingsPage {...props({ onPasswordChanged })} />);
    openPasswordForm();
    fireEvent.change(screen.getByLabelText("当前密码"), { target: { value: "old-password" } });
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "rkt9876543!" } });
    fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value: "rkt9876543!" } });
    fireEvent.click(screen.getByRole("button", { name: "更新密码" }));

    await waitFor(() => expect(onPasswordChanged).toHaveBeenCalledWith("token-2", nextUser));
    expect(await screen.findByText("密码已更新，当前登录仍然有效")).toBeInTheDocument();
  });

  it("replaces the Cookie session reference and keeps the server deadline after a password change", async () => {
    const apiBase = window.location.origin;
    const expiresAt = 1_800_000_000;
    const onPasswordChanged = vi.fn();
    stubAccountFetch(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(`${apiBase}/auth/me/password`);
      const headers = new Headers(init?.headers);
      expect(headers.get(SESSION_HEADER)).toBe("old-session");
      expect(headers.has("Authorization")).toBe(false);
      return Response.json({ user: account, session_id: "rotated-session", expires_at: expiresAt });
    }));
    render(<AccountSettingsPage {...props({ apiBase, accessToken: cookieSessionReference("old-session"), onPasswordChanged })} />);
    openPasswordForm();
    fireEvent.change(screen.getByLabelText("当前密码"), { target: { value: "old-password" } });
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "a long memorable phrase" } });
    fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value: "a long memorable phrase" } });
    fireEvent.click(screen.getByRole("button", { name: "更新密码" }));

    await waitFor(() => expect(onPasswordChanged).toHaveBeenCalledWith(cookieSessionReference("rotated-session"), account, expiresAt * 1000));
  });

  it("requires the new policy at password change and leaves the old password unrestricted", () => {
    render(<AccountSettingsPage {...props()} />);
    openPasswordForm();
    fireEvent.change(screen.getByLabelText("当前密码"), { target: { value: "old" } });
    const password = screen.getByLabelText("新密码");
    expect(password).not.toHaveAttribute("maxlength");
    for (const value of ["x".repeat(7), "passwordpassword", "12345678", "x".repeat(129)]) {
      fireEvent.change(password, { target: { value } });
      fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value } });
      expect(screen.getByRole("button", { name: "更新密码" })).toBeDisabled();
      expect(password).toHaveAttribute("aria-invalid", "true");
    }
    fireEvent.change(password, { target: { value: "a long memorable phrase" } });
    fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value: "a long memorable phrase" } });
    expect(screen.getByRole("button", { name: "更新密码" })).toBeEnabled();
    expect(password).toHaveAttribute("aria-invalid", "false");
  });

  it("uploads an avatar for the current account", async () => {
    const onAccountChange = vi.fn();
    const nextUser = { ...account, has_avatar: true };
    stubAccountFetch(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://app.example.com/auth/me/avatar");
      expect(init?.method).toBe("POST");
      expect(init?.body).toBeInstanceOf(FormData);
      return new Response(JSON.stringify({ user: nextUser }), { status: 200 });
    }));

    render(<AccountSettingsPage {...props({ onAccountChange })} />);
    const file = new File(["avatar"], "face.png", { type: "image/png" });
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [file] }
    });

    await waitFor(() => expect(onAccountChange).toHaveBeenCalledWith(nextUser));
    expect(await screen.findByText("头像已更新")).toBeInTheDocument();
  });

  it("checks the avatar locally before uploading", () => {
    const fetchMock = vi.fn();
    stubAccountFetch(fetchMock);
    render(<AccountSettingsPage {...props()} />);
    const file = new File([new Uint8Array(2 * 1024 * 1024 + 1)], "face.png", { type: "image/png" });
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [file] }
    });

    expect(screen.getByRole("alert")).toHaveTextContent("图片不能超过 2MB");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offers a row of built-in avatars next to the upload entry", () => {
    render(<AccountSettingsPage {...props()} />);
    openPresets();

    const picker = screen.getByRole("group", { name: "奶龙头像" });
    const tiles = within(picker).getAllByRole("button");
    expect(tiles).toHaveLength(12);
    expect(tiles[0]).toHaveAccessibleName("使用开心奶龙");
    expect(tiles[0]).toHaveAttribute("aria-pressed", "false");
    expect(picker.querySelectorAll("img")).toHaveLength(12);
    // A photo upload stays available, so nothing is taken away from the person.
    expect(screen.getAllByRole("button", { name: "上传头像" })).toHaveLength(2);
  });

  it("applies a built-in avatar through the same upload endpoint", async () => {
    const onAccountChange = vi.fn();
    const nextUser = { ...account, has_avatar: true };
    const png = new File([new Uint8Array(1024)], "nailong-cheer.png", { type: "image/png" });
    raster.presetAvatarFile.mockResolvedValue(png);
    stubAccountFetch(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://app.example.com/auth/me/avatar");
      expect(init?.method).toBe("POST");
      const sent = (init?.body as FormData).get("file") as File;
      expect(sent.name).toBe("nailong-cheer.png");
      return new Response(JSON.stringify({ user: nextUser }), { status: 200 });
    }));

    render(<AccountSettingsPage {...props({ onAccountChange })} />);
    openPresets();
    const picker = screen.getByRole("group", { name: "奶龙头像" });
    const cheer = within(picker).getByRole("button", { name: "使用加油奶龙" });
    fireEvent.click(cheer);

    await waitFor(() => expect(onAccountChange).toHaveBeenCalledWith(nextUser));
    expect(await screen.findByText("已换成加油奶龙")).toBeInTheDocument();
    expect(cheer).toHaveAttribute("aria-pressed", "true");
    expect(raster.presetAvatarFile).toHaveBeenCalledWith(expect.objectContaining({ id: "nailong-cheer" }));
  });

  it("reports a built-in avatar that cannot be prepared", async () => {
    const onAccountChange = vi.fn();
    const fetchMock = vi.fn();
    raster.presetAvatarFile.mockRejectedValue(new Error("头像素材加载失败"));
    stubAccountFetch(fetchMock);

    render(<AccountSettingsPage {...props({ onAccountChange })} />);
    openPresets();
    const cheff = within(screen.getByRole("group", { name: "奶龙头像" })).getByRole("button", { name: "使用开心奶龙" });
    fireEvent.click(cheff);

    expect(await screen.findByRole("alert")).toHaveTextContent("头像素材加载失败");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onAccountChange).not.toHaveBeenCalled();
    expect(cheff).toHaveAttribute("aria-pressed", "false");
  });

  it("clears the built-in selection once a photo is uploaded", async () => {
    const nextUser = { ...account, has_avatar: true };
    raster.presetAvatarFile.mockResolvedValue(new File([new Uint8Array(64)], "nailong-wink.png", { type: "image/png" }));
    stubAccountFetch(vi.fn(async () => new Response(JSON.stringify({ user: nextUser }), { status: 200 })));

    render(<AccountSettingsPage {...props()} />);
    openPresets();
    const picker = screen.getByRole("group", { name: "奶龙头像" });
    const wink = within(picker).getByRole("button", { name: "使用眨眼奶龙" });
    fireEvent.click(wink);
    await waitFor(() => expect(wink).toHaveAttribute("aria-pressed", "true"));

    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(["photo"], "face.png", { type: "image/png" })] }
    });

    await waitFor(() => expect(wink).toHaveAttribute("aria-pressed", "false"));
    expect(await screen.findByText("头像已更新")).toBeInTheDocument();
  });

  it("lets a code-only account set an initial login password", async () => {
    const onPasswordChanged = vi.fn();
    stubAccountFetch(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://app.example.com/auth/me/password/set");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ new_password: "a-strong-initial-password" });
      return Response.json({ access_token: "token-with-pw", user: account });
    }));
    render(<AccountSettingsPage {...props({ account: { ...account, password_enabled: false }, onPasswordChanged })} />);
    expect(screen.getByRole("heading", { name: "设置登录密码" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "a-strong-initial-password" } });
    fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value: "a-strong-initial-password" } });
    fireEvent.click(screen.getByRole("button", { name: "设置密码" }));
    await waitFor(() => expect(onPasswordChanged).toHaveBeenCalledWith("token-with-pw", account));
    expect(await screen.findByText("登录密码已设置")).toBeInTheDocument();
  });

  it("lets a QQ-only account bind an email and lets a bound account unbind QQ", async () => {
    const onAccountChange = vi.fn();
    const onPasswordChanged = vi.fn();
    const boundUser: AuthUser = { ...account, email: "bound@example.com", qq_enabled: true, qq_bound: true, email_verified: true };
    stubAccountFetch(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/me/email/request") {
        expect(JSON.parse(String(init?.body))).toEqual({ email: "bound@example.com" });
        return Response.json({ ok: true });
      }
      if (path === "/auth/me/email/confirm") {
        expect(JSON.parse(String(init?.body))).toEqual({ email: "bound@example.com", code: "123456" });
        return Response.json({ access_token: "token-bound", user: boundUser });
      }
      if (path === "/auth/qq/bind" && init?.method === "DELETE") {
        return Response.json({ user: { ...boundUser, qq_bound: false } });
      }
      throw new Error(`Unexpected ${path}`);
    }));

    const { rerender } = render(
      <AccountSettingsPage
        {...props({
          account: { ...account, email: "qq@qq.tuantuan.invalid", qq_only: true, qq_enabled: true, qq_bound: true },
          onAccountChange,
          onPasswordChanged,
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "绑定邮箱" }));
    fireEvent.change(screen.getByLabelText("新邮箱地址"), { target: { value: "bound@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "发送验证码" }));
    const code = await screen.findByRole("textbox", { name: "邮箱验证码" });
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "确认绑定" }));
    await waitFor(() => expect(onPasswordChanged).toHaveBeenCalledWith("token-bound", boundUser));

    rerender(<AccountSettingsPage {...props({ account: boundUser, onAccountChange, onPasswordChanged })} />);
    fireEvent.click(screen.getByRole("button", { name: "解绑 QQ" }));
    fireEvent.click(screen.getByRole("button", { name: "确认解绑" }));
    await waitFor(() => expect(onAccountChange).toHaveBeenCalledWith({ ...boundUser, qq_bound: false }));
  });

  it("prompts for security email verification code when OTP account upgrades password after grace window", async () => {
    const onPasswordChanged = vi.fn();
    let setAttempts = 0;
    const upgradedUser = { email: "otp@example.com", email_verified: true };
    stubAccountFetch(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/me/password/set") {
        setAttempts += 1;
        const body = JSON.parse(String(init?.body));
        if (setAttempts === 1) {
          expect(body).toEqual({ new_password: "a-new-strong-password" });
          return Response.json({ detail: "为了账号安全，请先验证当前邮箱验证码" }, { status: 403 });
        }
        expect(body).toEqual({ new_password: "a-new-strong-password", verification_code: "654321" });
        return Response.json({ access_token: "upgraded-tok", user: upgradedUser });
      }
      if (path === "/auth/me/security-code/request") {
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected ${path}`);
    }));

    render(
      <AccountSettingsPage
        {...props({
          account: { ...account, email: "otp@example.com", password_enabled: false, email_verified: true },
          onPasswordChanged,
        })}
      />,
    );
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "a-new-strong-password" } });
    fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value: "a-new-strong-password" } });
    fireEvent.click(screen.getByRole("button", { name: "设置密码" }));

    expect(await screen.findByLabelText("当前邮箱安全验证码")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发送安全验证码" }));
    await waitFor(() => expect(screen.getByLabelText("当前邮箱安全验证码")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("当前邮箱安全验证码"), { target: { value: "654321" } });
    fireEvent.click(screen.getByRole("button", { name: "设置密码" }));
    await waitFor(() => expect(onPasswordChanged).toHaveBeenCalledWith("upgraded-tok", upgradedUser));
  });

  it("loads active device sessions on demand and revokes other devices", async () => {
    stubAccountFetch(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/me/sessions") {
        return Response.json({
          items: [
            { id: "aaaa1111bbbb2222", current: true, created_at: 1700000000, last_used_at: 1700001000, expires_at: 1701000000, user_agent: "Chrome · Windows", ip_hint: "127.0.0.1", persistent: true },
            { id: "cccc3333dddd4444", current: false, created_at: 1700000000, last_used_at: 1700000500, expires_at: 1700086400, user_agent: "Safari · macOS", ip_hint: "203.0.*.*", persistent: false },
          ],
        });
      }
      if (path === "/auth/me/sessions/cccc3333dddd4444" && init?.method === "DELETE") {
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected ${path}`);
    }));
    render(<AccountSettingsPage {...props()} />);
    fireEvent.click(screen.getByRole("button", { name: "查看活跃设备" }));
    expect(await screen.findByText("Chrome · Windows")).toBeInTheDocument();
    expect(screen.getByText("Safari · macOS")).toBeInTheDocument();
    expect(screen.getByText("当前设备")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "下线" }));
    // 确认前不发请求。
    expect(screen.getByRole("alertdialog", { name: "下线这台设备？" })).toHaveTextContent("Safari · macOS 需要重新登录");
    fireEvent.click(screen.getByRole("button", { name: "确认下线" }));
    await waitFor(() => expect(screen.queryByText("Safari · macOS")).not.toBeInTheDocument());
  });
});
