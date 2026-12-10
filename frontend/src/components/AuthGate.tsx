import { FormEvent, ReactNode, useEffect, useRef, useState } from "react";
import { Eye, EyeOff, Lock, Mail, Moon, Sun } from "lucide-react";
import qqConnectLogo from "./qq-connect-logo.png";
import { ApiError, createApiClient } from "../api/client";
import { COOKIE_SESSION_MARKER, SESSION_HEADER, supportsCookieSession } from "../api/sessionHeaders";
import { AuthUser, UpdateSession, validateAuthUser, validateSession } from "../features/auth/session";
import { useAuthSession } from "../features/auth/useAuthSession";
import { beginQq, canUseQq, clearQqReturn, finishQq, readQqReturn } from "../features/auth/qq";
import { privacyPolicyHash, publicFeedbackUrl } from "../routing";
import { AuthEmailInput } from "./AuthEmailInput";
import { AuthFlowScene } from "./AuthFlowScene";
import { PageLoading } from "./PageLoading";
import { readStorageItem, removeStorageItem, writeStorageItem } from "../storage";
import { PublicSiteFooter, PublicSiteLinks } from "./PublicSiteFooter";
import { QqGroupEntry } from "./QqGroupEntry";
import { ThemeToggleButton } from "./ThemeToggleButton";
import { PasswordGuidance } from "./PasswordGuidance";
import { legacyPasswordMaxLength, newPasswordError } from "../features/auth/passwordPolicy";
export type { AuthUser } from "../features/auth/session";
import "./auth-gate.css";

type AuthConfig = { enabled: boolean; setup_required: boolean; registration_open?: boolean; qq_enabled?: boolean; email_otp_available?: boolean };
type FieldErrors = { email?: string; password?: string; passwordConfirmation?: string; code?: string };
type LoginIssue = { kind: "credentials" | "unregistered" | "network" | "throttled" | "exists" | "generic"; message: string; field?: keyof FieldErrors; retryAfterSeconds?: number };

const rememberedEmailKey = "tuantuan-remembered-email";
const emailResendDelayMs = 60_000;
const emailToastDurationMs = 3_000;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const qqBoundMessage = "QQ 已绑定，下次可用 QQ 登录此账户。";

function validateEmail(email: string, registering: boolean): string | undefined {
  const normalized = email.trim();
  if (!normalized) return "请输入邮箱";
  if (normalized.length > 320) return "邮箱不能超过 320 个字符";
  if (registering && !emailPattern.test(normalized)) return "请输入有效的邮箱地址";
  return undefined;
}

function classifyLoginError(reason: unknown, registering: boolean): LoginIssue {
  const message = reason instanceof Error ? reason.message : "登录失败，请稍后重试";
  const endpoint = registering ? "/auth/register" : "/auth/login";
  const status = reason instanceof ApiError ? reason.status : undefined;
  if (/failed to fetch|networkerror|load failed|网络|无法连接|请求超时/i.test(message)) {
    return { kind: "network", message: "暂时无法连接登录服务，请检查连接后重试。" };
  }
  if (status === 429 || message.includes("次数过多") || message.includes(`${endpoint} 请求失败（429）`)) {
    return { kind: "throttled", message: message.includes("请在") ? message : "登录失败次数过多，请稍后再试。", retryAfterSeconds: reason instanceof ApiError ? reason.retryAfterSeconds : 0 };
  }
  if (!registering && status === 404 && message === "该邮箱尚未注册") {
    return { kind: "unregistered", message, field: "email" };
  }
  if ((registering && status === 409) || message.includes("已注册") || message.includes(`${endpoint} 请求失败（409）`)) {
    return { kind: "exists", message: "该邮箱已注册，请直接登录。", field: "email" };
  }
  if (status === 401 || message.includes("邮箱或密码") || message.includes(`${endpoint} 请求失败（401）`)) {
    return { kind: "credentials", message: message === "密码不正确" ? "密码不正确，请重新输入。" : "邮箱或密码不正确，请核对后重试。", field: "password" };
  }
  return { kind: "generic", message };
}

function validateLoginFields(input: {
  email: string;
  password: string;
  passwordConfirmation: string;
  registering: boolean;
  confirmPassword?: boolean;
}): FieldErrors {
  const next: FieldErrors = {};
  const emailError = validateEmail(input.email, input.registering);
  if (emailError) next.email = emailError;
  if (!input.password) next.password = "请输入密码";
  else if (input.registering) next.password = newPasswordError(input.password, input.email);
  else if (Array.from(input.password).length > legacyPasswordMaxLength) next.password = "密码不能超过 500 个字符";
  if (!next.password) delete next.password;
  if (input.registering && input.confirmPassword !== false) {
    if (!input.passwordConfirmation) next.passwordConfirmation = "请再次输入密码";
    else if (input.password.normalize("NFC") !== input.passwordConfirmation.normalize("NFC")) next.passwordConfirmation = "两次输入的密码不一致";
  }
  return next;
}

/** 在应用入口验证会话并处理邮箱登录、注册与 QQ 回调。 */
export function AuthGate({ apiBase, children, publicPage }: { apiBase: string; children: (accessToken: string, onLogout: () => void, user: AuthUser, updateSession: UpdateSession) => ReactNode; publicPage?: (signedIn: boolean) => ReactNode }) {
  const showingPublicPage = Boolean(publicPage);
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [qqReturn, setQqReturn] = useState(readQqReturn);
  const completingQq = (qqReturn === "login" || qqReturn === "bind") && canUseQq(apiBase);
  const cookie = supportsCookieSession(apiBase);
  const { authenticated, restoring, restoreError, notice, logoutBusy, logoutError, retryRestore, logout, updateSession, acceptSession } = useAuthSession(apiBase, !showingPublicPage || completingQq);
  const token = authenticated?.token ?? null;
  const [qqConfirmation, setQqConfirmation] = useState<string | null>(null);
  const [bindingQq, setBindingQq] = useState(false);
  const [qqBusy, setQqBusy] = useState(false);
  const [qqNotice, setQqNotice] = useState<{ message: string; error: boolean } | null>(null);
  const acceptSessionRef = useRef(acceptSession);
  acceptSessionRef.current = acceptSession;
  const qqExchange = useRef<{ apiBase: string; token: string | null; result: Promise<unknown> } | null>(null);
  const [registering, setRegistering] = useState(false);
  const [pendingCreation, setPendingCreation] = useState(false);
  const creating = registering || pendingCreation;
  const [rememberedEmail] = useState(() => readStorageItem(rememberedEmailKey) ?? "");
  const [email, setEmail] = useState(rememberedEmail);
  const [rememberEmail, setRememberEmail] = useState(Boolean(rememberedEmail));
  const [password, setPassword] = useState("");
  const [useEmailCode, setUseEmailCode] = useState(false);
  const [codeRequested, setCodeRequested] = useState(false);
  const [requestingEmailCode, setRequestingEmailCode] = useState(false);
  const [code, setCode] = useState("");
  const showEmailOtp = config?.email_otp_available === true && !creating && !bindingQq && !config.setup_required;
  const emailOtp = showEmailOtp && useEmailCode;
  const [passwordConfirmation, setPasswordConfirmation] = useState("");
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [bootNonce, setBootNonce] = useState(0);
  const [error, setError] = useState("");
  const [errorKind, setErrorKind] = useState<LoginIssue["kind"] | "">("");
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [resendUntil, setResendUntil] = useState(0);
  const [now, setNow] = useState(Date.now);
  const cooldown = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));
  const resendSeconds = Math.max(0, Math.ceil((resendUntil - now) / 1000));
  const timingUntil = Math.max(cooldownUntil, resendUntil);
  const chosenMode = useRef(false);
  const submitController = useRef<AbortController | null>(null);
  const focusAfterSubmit = useRef<keyof FieldErrors | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const emailInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);
  const passwordConfirmationRef = useRef<HTMLInputElement>(null);
  const qqChoiceHeadingRef = useRef<HTMLHeadingElement>(null);

  function dismissQqReturn() {
    clearQqReturn();
    setQqReturn(null);
    setQqConfirmation(null);
    setBindingQq(false);
  }

  useEffect(() => {
    if (!qqReturn || !canUseQq(apiBase)) return;
    const binding = qqReturn.startsWith("bind");
    const complete = (message = "", error = true) => {
      dismissQqReturn();
      if (message) setQqNotice({ message, error });
    };
    if (qqReturn.endsWith("cancelled")) {
      complete("已取消 QQ 授权。", false);
      return;
    }
    if (qqReturn !== "login" && qqReturn !== "bind") {
      complete("未能完成 QQ 授权，请重试。");
      return;
    }
    if (restoring) return;
    if (binding && !authenticated) {
      complete("请先登录原来的团团账号，再重新绑定 QQ。");
      return;
    }
    if (!binding && token) {
      complete("请先退出当前账户，再使用 QQ 登录。");
      return;
    }
    if (!qqExchange.current) {
      qqExchange.current = { apiBase, token, result: finishQq(apiBase, token ?? undefined) };
    }
    if (qqExchange.current.apiBase !== apiBase || qqExchange.current.token !== token) {
      complete("登录状态已改变，请重新授权 QQ。");
      return;
    }
    let cancelled = false;
    void qqExchange.current.result.then((payload) => {
      if (cancelled) return;
      if (!binding && payload && typeof payload === "object" && "confirmation" in payload && typeof payload.confirmation === "string") {
        setQqConfirmation(payload.confirmation);
        return;
      }
      if (binding && authenticated) {
        acceptSessionRef.current({ ...authenticated, user: validateAuthUser(payload) });
      } else {
        acceptSessionRef.current(validateSession(payload, cookie));
      }
      complete(binding ? qqBoundMessage : "", false);
    }).catch((reason: unknown) => {
      if (!cancelled) complete(reason instanceof Error ? reason.message : "未能完成 QQ 授权，请重试。");
    });
    return () => { cancelled = true; };
  }, [apiBase, authenticated, cookie, qqReturn, restoring, token]);

  useEffect(() => {
    if (!qqConfirmation || showingPublicPage) return;
    if (bindingQq) emailInputRef.current?.focus();
    else qqChoiceHeadingRef.current?.focus();
  }, [bindingQq, qqConfirmation, showingPublicPage]);

  useEffect(() => {
    if (busy || !focusAfterSubmit.current) return;
    const field = focusAfterSubmit.current;
    focusAfterSubmit.current = null;
    const inputs = { email: emailInputRef, password: passwordInputRef, passwordConfirmation: passwordConfirmationRef, code: codeInputRef };
    inputs[field].current?.focus();
  }, [busy]);

  useEffect(() => {
    if (token || restoring || showingPublicPage || completingQq) return;
    const controller = new AbortController();
    let cancelled = false;
    void createApiClient(apiBase)<AuthConfig>("/auth/config", { signal: controller.signal })
      .then((next) => {
        if (cancelled) return;
        setConfig(next);
        if (!chosenMode.current) setRegistering(Boolean(next.setup_required && next.registration_open !== false));
        if (next.registration_open === false) setRegistering(false);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        const raw = reason instanceof Error ? reason.message : "无法连接登录服务";
        setError(/failed to fetch|networkerror|load failed/i.test(raw)
          ? "无法连接本地服务，请点重新连接。若反复失败，请完全退出后重开 团团。"
          : raw);
      });
    return () => { cancelled = true; controller.abort(); };
  }, [apiBase, token, bootNonce, completingQq, restoring, showingPublicPage]);

  useEffect(() => {
    if (!showingPublicPage) return;
    submitController.current?.abort();
    submitController.current = null;
    setBusy(false);
    setUseEmailCode(false);
    setCodeRequested(false);
    setResendUntil(0);
    setCode("");
    setPassword("");
    setPasswordConfirmation("");
    setPasswordVisible(false);
    setPendingCreation(false);
    setFieldErrors({});
    setError("");
    setErrorKind("");
    focusAfterSubmit.current = null;
  }, [showingPublicPage]);

  useEffect(() => {
    setBusy(false);
    setUseEmailCode(false);
    setCodeRequested(false);
    setResendUntil(0);
    setCode("");
    setPendingCreation(false);
    return () => { submitController.current?.abort(); submitController.current = null; };
  }, [apiBase, token]);

  useEffect(() => {
    if (!timingUntil) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      const next = Date.now();
      setNow(next);
      if (next >= timingUntil) {
        setCooldownUntil(0);
        setResendUntil(0);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [timingUntil]);

  function switchMode(next: boolean) {
    chosenMode.current = true;
    setRegistering(next);
    switchLoginMethod(false);
    setPendingCreation(false);
    setFieldErrors(next && email ? { email: validateEmail(email, true) } : {});
    setQqNotice(null);
  }

  function switchLoginMethod(next: boolean) {
    setUseEmailCode(next);
    setCodeRequested(false);
    setResendUntil(0);
    setCode("");
    setPassword("");
    setPasswordConfirmation("");
    setPasswordVisible(false);
    setFieldErrors({});
    setError("");
    setErrorKind("");
  }

  async function startQq() {
    if (busy || qqBusy) return;
    setQqBusy(true);
    setQqNotice(null);
    try {
      await beginQq(apiBase);
    } catch (reason) {
      setQqNotice({ message: reason instanceof Error ? reason.message : "无法连接 QQ，请重试。", error: true });
      setQqBusy(false);
    }
  }

  async function createQqAccount() {
    if (!qqConfirmation || restoring || token || submitController.current) return;
    const controller = new AbortController();
    submitController.current = controller;
    setBusy(true);
    try {
      const payload = await finishQq(apiBase, undefined, { action: "create", confirmation: qqConfirmation }, controller.signal);
      if (!controller.signal.aborted) acceptSessionRef.current(validateSession(payload, cookie));
    } catch (reason) {
      if (!controller.signal.aborted) {
        setQqNotice({ message: reason instanceof Error ? reason.message : "无法创建账号，请重新授权 QQ。", error: true });
      }
    } finally {
      if (submitController.current === controller) submitController.current = null;
      if (!controller.signal.aborted) {
        dismissQqReturn();
        setBusy(false);
      }
    }
  }

  function focusFirstInvalid(next: FieldErrors) {
    if (next.email) emailInputRef.current?.focus();
    else if (next.password) passwordInputRef.current?.focus();
    else if (next.passwordConfirmation) passwordConfirmationRef.current?.focus();
    else if (next.code) codeInputRef.current?.focus();
  }

  async function submit(event: FormEvent, resend = false) {
    event.preventDefault();
    if (busy || qqBusy || submitController.current || cooldown) return;
    const requestingCode = emailOtp && (!codeRequested || resend);
    if (requestingCode && resendSeconds > 0) return;
    const normalizedEmail = email.trim().toLowerCase();
    const nextFields: FieldErrors = emailOtp ? {} : validateLoginFields({
      email,
      password,
      passwordConfirmation,
      registering: creating,
      confirmPassword: registering
    });
    if (emailOtp) {
      const emailError = validateEmail(email, true);
      if (emailError) nextFields.email = emailError;
      if (!requestingCode && !/^\d{6}$/.test(code.trim())) nextFields.code = "请输入 6 位数字验证码";
    }
    setFieldErrors(nextFields);
    if (Object.keys(nextFields).length) {
      setError("");
      focusFirstInvalid(nextFields);
      return;
    }
    const controller = new AbortController();
    submitController.current = controller;
    setBusy(true);
    setRequestingEmailCode(requestingCode);
    setError("");
    setErrorKind("");
    try {
      const fetchJson = createApiClient(apiBase);
      const options = { method: "POST", signal: controller.signal };
      if (requestingCode) {
        await fetchJson<{ ok: true }>("/auth/email-otp/login/request", {
          ...options,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: normalizedEmail })
        });
        if (controller.signal.aborted) return;
        const acceptedAt = Date.now();
        setNow(acceptedAt);
        setResendUntil(acceptedAt + emailResendDelayMs);
        setCodeRequested(true);
        focusAfterSubmit.current = "code";
        return;
      }
      const endpoint = emailOtp ? "/auth/email-otp/login/verify" : creating ? "/auth/register" : "/auth/login";
      const payload = await fetchJson(endpoint, {
        ...options,
        headers: { "Content-Type": "application/json", ...(cookie && { [SESSION_HEADER]: COOKIE_SESSION_MARKER }) },
        body: JSON.stringify(emailOtp ? { email: normalizedEmail, code: code.trim() } : { email: normalizedEmail, password })
      });
      if (controller.signal.aborted) return;
      let next = validateSession(payload, cookie);
      if (bindingQq && qqConfirmation) {
        try {
          const bound = await finishQq(apiBase, next.token, { action: "bind", confirmation: qqConfirmation }, controller.signal);
          if (controller.signal.aborted) return;
          next = { ...next, user: validateAuthUser(bound) };
          setQqNotice({ message: qqBoundMessage, error: false });
        } catch (reason) {
          if (controller.signal.aborted) return;
          const detail = reason instanceof Error ? `（${reason.message}）` : "";
          setQqNotice({ message: `已登录，QQ 绑定未完成${detail}。可在「设置 → 账号」重新绑定。`, error: true });
        }
        dismissQqReturn();
      }
      setPassword("");
      setPasswordConfirmation("");
      setPasswordVisible(false);
      chosenMode.current = true;
      setRegistering(false);
      setPendingCreation(false);
      if (!creating && !bindingQq && rememberEmail) {
        writeStorageItem(rememberedEmailKey, normalizedEmail);
      }
      acceptSession(next);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (emailOtp) {
        const message = reason instanceof Error ? reason.message : "邮箱验证码登录失败，请重试。";
        setError(message);
        if (reason instanceof ApiError && reason.retryAfterSeconds) {
          setCooldownUntil(Date.now() + reason.retryAfterSeconds * 1000);
        }
        focusAfterSubmit.current = requestingCode && !codeRequested ? "email" : "code";
        return;
      }
      const issue = classifyLoginError(reason, creating);
      if (issue.kind === "unregistered" && !bindingQq && config?.registration_open !== false) {
        setPendingCreation(true);
        setFieldErrors({ email: validateEmail(email, true) });
        focusAfterSubmit.current = "password";
        return;
      }
      if (issue.kind === "exists" && pendingCreation) setPendingCreation(false);
      setError(issue.message);
      setErrorKind(issue.kind);
      if (issue.retryAfterSeconds) setCooldownUntil(Date.now() + issue.retryAfterSeconds * 1000);
      setFieldErrors(issue.field ? { [issue.field]: issue.message } : {});
      focusAfterSubmit.current = issue.field ?? null;
    } finally {
      if (submitController.current === controller) submitController.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (publicPage) return publicPage(Boolean(authenticated));
  if (logoutBusy) return <AuthStatus message="正在退出登录…" />;
  if (restoring) {
    if (!restoreError) return <PageLoading label="正在启动 团团…" fullScreen />;
    return (
      <AuthStatus
        message={restoreError}
        alert
        onRetry={retryRestore}
      />
    );
  }
  if (!qqConfirmation && completingQq) return <AuthStatus message="正在完成 QQ 授权…" />;
  if (token && authenticated) {
    return <>
      {qqNotice ? <div className={`auth-session-error${qqNotice.error ? "" : " auth-session-notice"}`} role={qqNotice.error ? "alert" : "status"}>
        {qqNotice.message}<button type="button" onClick={() => setQqNotice(null)}>关闭</button>
      </div> : null}
      {logoutError ? <div className="auth-session-error" role="alert">{logoutError}<button type="button" onClick={() => void logout()}>重试退出</button></div> : null}
      {children(token, () => { setQqNotice(null); void logout(); }, authenticated.user, updateSession)}
    </>;
  }
  const choosingQq = Boolean(qqConfirmation && !bindingQq);
  if (!qqConfirmation && error && !config) {
    return <AuthStatus message={error} alert onRetry={() => { setError(""); setBootNonce((value) => value + 1); }} />;
  }
  if (!qqConfirmation && !config) return <AuthStatus message="正在连接登录服务…" />;
  const showQq = typeof config?.qq_enabled === "boolean" && canUseQq(apiBase);
  const qqEnabled = showQq && config?.qq_enabled === true;
  const showModeButtons = !bindingQq && !pendingCreation && config?.registration_open !== false;
  const confirmMismatch = Boolean(registering && passwordConfirmation && password.normalize("NFC") !== passwordConfirmation.normalize("NFC"));
  const livePasswordError = creating && password ? newPasswordError(password, email) : undefined;
  const title = bindingQq ? "登录已有账号" : creating ? (qqEnabled ? "创建团团账户" : "创建本地账户") : "欢迎登录";
  const submitLabel = emailOtp && !codeRequested ? "获取验证码" : bindingQq ? "登录并绑定 QQ" : pendingCreation ? "创建并登录" : registering ? "创建账号" : "登录";
  const submittingForm = busy && !(codeRequested && requestingEmailCode);
  const submittingLabel = emailOtp && !codeRequested ? "正在发送…" : bindingQq ? "正在登录并绑定…" : creating ? "正在创建…" : "正在登录…";
  return (
    <AuthGateShell>
      <div className="auth-layout">
        <div className="auth-welcome">
          <p className="auth-welcome-title">欢迎回到 <strong lang="en">TuanTuan</strong></p>
          <p className="auth-welcome-copy">让创造与灵感，自然流动</p>
        </div>
        <div className="auth-shell">
        {choosingQq ? <section className="auth-card" aria-labelledby="auth-qq-choice-title" aria-busy={busy}>
          <div className="auth-heading">
            <h2 id="auth-qq-choice-title" className="auth-form-title" ref={qqChoiceHeadingRef} tabIndex={-1}>继续使用 QQ</h2>
          </div>
          <p className="auth-qq-description">这个 QQ 还未绑定团团账号。</p>
          <button className="auth-submit" type="button" disabled={busy} onClick={() => { switchMode(false); setBindingQq(true); }}>
            登录已有账号并绑定
          </button>
          <button className="auth-submit auth-secondary-button" type="button" disabled={busy} onClick={() => void createQqAccount()}>
            {busy ? "正在创建…" : "创建新账号"}
          </button>
          <p className="auth-mode-switch"><button type="button" disabled={busy} onClick={dismissQqReturn}>返回登录</button></p>
          <PublicSiteLinks links={authSupportLinks} label="登录帮助" />
        </section> : <form className="auth-card" onSubmit={(event) => void submit(event)} noValidate aria-busy={busy} aria-labelledby="auth-form-title">
          <h2 className={showModeButtons ? "auth-visually-hidden" : "auth-form-title"} id="auth-form-title">{title}</h2>
          {showModeButtons ? (
            <div className="auth-mode-buttons" role="group" aria-label="账号操作" onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              const next = event.currentTarget.querySelector<HTMLButtonElement>('button[aria-pressed="false"]:enabled');
              if (!next) return;
              event.preventDefault();
              next.focus();
              next.click();
            }}>
              <button type="button" aria-label="切换到登录" aria-pressed={!registering} disabled={busy || qqBusy} onClick={() => switchMode(false)}>登录</button>
              <button type="button" aria-label="切换到注册" aria-pressed={registering} disabled={busy || qqBusy} onClick={() => switchMode(true)}>注册</button>
            </div>
          ) : null}
          {bindingQq ? <p className="auth-qq-description">登录后，这个 QQ 将绑定到该账号。</p> : null}
          {notice ? <p className="auth-notice" role="status">{notice}</p> : null}
          {pendingCreation ? <p className="auth-create-notice" role="status">该邮箱尚未注册。确认邮箱无误后，点击「创建并登录」将使用当前邮箱和密码创建{qqEnabled ? "团团" : "本地"}账户，并自动登录。</p> : null}
          <div className="auth-fields">
            <div className="auth-field">
              <div className="auth-field-with-icon">
                <Mail className="auth-field-icon" size={20} aria-hidden="true" />
                <AuthEmailInput
                  inputRef={emailInputRef}
                  registering={creating}
                  value={email}
                  disabled={busy}
                  error={fieldErrors.email}
                  onChange={(nextEmail) => {
                    setEmail(nextEmail);
                    if (emailOtp) {
                      setCodeRequested(false);
                      setResendUntil(0);
                      setCode("");
                      setError("");
                      setFieldErrors({ email: validateEmail(nextEmail, true) });
                      return;
                    }
                    if (pendingCreation) {
                      setPendingCreation(false);
                      setError("");
                      setErrorKind("");
                      setFieldErrors({ email: validateEmail(nextEmail, registering) });
                    } else {
                      setFieldErrors((current) => ({ ...current, email: validateEmail(nextEmail, registering) }));
                    }
                  }}
                />
              </div>
              {fieldErrors.email ? <small id="auth-email-error" className="auth-field-error">{fieldErrors.email}</small> : null}
            </div>
            {emailOtp ? (codeRequested ? (
              <div className="auth-field">
                <span className="auth-field-with-icon">
                  <Mail className="auth-field-icon" size={20} aria-hidden="true" />
                  <input
                    id="auth-email-code"
                    ref={codeInputRef}
                    name="code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="请输入 6 位验证码"
                    value={code}
                    disabled={busy}
                    aria-invalid={Boolean(fieldErrors.code)}
                    aria-describedby={fieldErrors.code ? "auth-email-code-error" : undefined}
                    onChange={(event) => {
                      setCode(event.target.value);
                      setError("");
                      if (fieldErrors.code) setFieldErrors((current) => ({ ...current, code: undefined }));
                    }}
                  />
                  <label className="auth-floating-label" htmlFor="auth-email-code">邮箱验证码</label>
                </span>
                {fieldErrors.code ? <small id="auth-email-code-error" className="auth-field-error" role="alert">{fieldErrors.code}</small> : null}
              </div>
            ) : config?.registration_open !== false ? <p className="auth-notice">新邮箱验证后将自动创建账号。</p> : null) : <div className="auth-field">
              <span className="auth-password-field auth-field-with-icon">
                <Lock className="auth-field-icon" size={20} aria-hidden="true" />
                <input
                  id="auth-password"
                  ref={passwordInputRef}
                  type={passwordVisible ? "text" : "password"}
                  name="password"
                  autoComplete={creating ? "new-password" : "current-password"}
                  placeholder={creating ? "设置登录密码" : "请输入密码"}
                  value={password}
                  disabled={busy}
                  aria-invalid={Boolean(fieldErrors.password || livePasswordError)}
                  aria-describedby={[creating ? "auth-password-guidance" : "", fieldErrors.password ? "auth-password-error" : ""].filter(Boolean).join(" ") || undefined}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    if (fieldErrors.password) setFieldErrors((current) => ({ ...current, password: undefined }));
                  }}
                />
                <label className="auth-floating-label" htmlFor="auth-password">密码</label>
                <button
                  className="auth-show-password"
                  type="button"
                  aria-label={passwordVisible ? "隐藏密码" : "显示密码"}
                  aria-pressed={passwordVisible}
                  disabled={busy}
                  aria-controls="auth-password"
                  onClick={() => setPasswordVisible((visible) => !visible)}
                >
                  {passwordVisible ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                </button>
              </span>
              {creating ? <PasswordGuidance password={password} email={email} id="auth-password-guidance" /> : null}
              {fieldErrors.password ? <small id="auth-password-error" className="auth-field-error" role="alert">{fieldErrors.password}</small> : null}
            </div>}
            {registering ? (
              <div className="auth-field">
                <span className="auth-password-field auth-field-with-icon">
                  <Lock className="auth-field-icon" size={20} aria-hidden="true" />
                  <input
                    id="auth-password-confirm"
                    ref={passwordConfirmationRef}
                    type={passwordVisible ? "text" : "password"}
                    autoComplete="new-password"
                    placeholder="再次输入密码"
                    value={passwordConfirmation}
                    disabled={busy}
                    aria-invalid={Boolean(fieldErrors.passwordConfirmation || confirmMismatch)}
                    aria-describedby={fieldErrors.passwordConfirmation || confirmMismatch ? "auth-password-confirm-error" : undefined}
                    onChange={(event) => {
                      setPasswordConfirmation(event.target.value);
                      if (fieldErrors.passwordConfirmation) setFieldErrors((current) => ({ ...current, passwordConfirmation: undefined }));
                    }}
                  />
                  <label className="auth-floating-label" htmlFor="auth-password-confirm">确认密码</label>
                </span>
                {fieldErrors.passwordConfirmation || confirmMismatch ? <small id="auth-password-confirm-error" className="auth-field-error">{fieldErrors.passwordConfirmation || "两次输入的密码不一致"}</small> : null}
              </div>
            ) : null}
          </div>
          {!creating && !bindingQq ? (
            <div className="auth-utilities">
              <label className="auth-remember">
                <input
                  type="checkbox"
                  checked={rememberEmail}
                  disabled={busy}
                  aria-describedby="auth-remember-description"
                  onChange={(event) => {
                    setRememberEmail(event.target.checked);
                    if (!event.target.checked) removeStorageItem(rememberedEmailKey);
                  }}
                />
                记住我
              </label>
              <span className="auth-visually-hidden" id="auth-remember-description">仅在这台设备上记住登录邮箱</span>
              {emailOtp ? <span className="auth-mode-switch">
                {codeRequested && <button
                  type="button"
                  disabled={busy || qqBusy || cooldown > 0 || resendSeconds > 0}
                  onClick={(event) => void submit(event, true)}
                >
                  {busy && requestingEmailCode ? "发送中…" : resendSeconds ? `${resendSeconds} 秒后可重发` : "重新发送验证码"}
                </button>}
              </span> : <details className="auth-password-help">
                <summary>忘记密码？</summary>
                <p>{qqEnabled ? "已绑定 QQ 的账号可以通过 QQ 登录。其他账号请联系团团支持。" : "请联系团团支持，获取账号恢复帮助。"}</p>
              </details>}
            </div>
          ) : null}
          {emailOtp ? <div className="auth-email-toast" role="status">
            {now < resendUntil - emailResendDelayMs + emailToastDurationMs ? <span>验证码发送成功</span> : null}
          </div> : null}
          {error && !fieldErrors.password ? (
            <p className="auth-error" role="alert">
              <span>{error}</span>
              {errorKind === "exists" ? <button type="button" className="auth-error-action" onClick={() => switchMode(false)}>去登录</button> : null}
              {errorKind === "network" ? <button type="button" className="auth-error-action" onClick={() => { setError(""); setErrorKind(""); setBootNonce((value) => value + 1); }}>重新连接</button> : null}
            </p>
          ) : null}
          {qqNotice ? <p className={qqNotice.error ? "auth-error" : "auth-notice"} role={qqNotice.error ? "alert" : "status"}>{qqNotice.message}</p> : null}
          <button className="auth-submit" type="submit" disabled={busy || qqBusy || cooldown > 0} aria-busy={submittingForm}>
            {cooldown ? `${cooldown} 秒后重试` : submittingForm ? submittingLabel : submitLabel}
          </button>
          {showEmailOtp || (showQq && !bindingQq) ? (
            <div className="auth-qq-options" role="group" aria-labelledby="auth-qq-label">
              <div className="auth-qq-divider" id="auth-qq-label">{creating ? "其他注册方式" : "其他登录方式"}</div>
              <div className={`auth-login-options${showEmailOtp && showQq ? " auth-login-options-pair" : ""}`}>
                {showEmailOtp ? (
                  <button
                    className="auth-qq-button"
                    type="button"
                    disabled={busy || qqBusy}
                    aria-label={emailOtp ? "返回密码登录" : "使用邮箱验证码登录"}
                    onClick={() => {
                      switchLoginMethod(!emailOtp);
                      emailInputRef.current?.focus();
                    }}
                  >
                    <span className="auth-option-icon">
                      {emailOtp ? <Lock aria-hidden="true" /> : <Mail aria-hidden="true" />}
                    </span>
                    {emailOtp ? "密码登录" : "邮箱验证码"}
                  </button>
                ) : null}
                {showQq && !bindingQq ? (
                  <button
                    className="auth-qq-button"
                    type="button"
                    disabled={!qqEnabled || busy || qqBusy}
                    aria-label={creating ? "使用 QQ 注册" : "使用 QQ 登录"}
                    aria-busy={qqBusy}
                    onClick={() => void startQq()}
                  >
                    <span className="auth-option-icon"><img src={qqConnectLogo} alt="" /></span>
                    {creating ? "QQ 注册" : "QQ 登录"}
                  </button>
                ) : null}
              </div>
              {qqBusy ? <p className="auth-notice" role="status">正在前往 QQ…</p> : null}
            </div>
          ) : null}
          {bindingQq || pendingCreation ? (
            <p className="auth-mode-switch">
              <button type="button" onClick={() => { switchMode(false); setBindingQq(false); }} disabled={busy}>
                {bindingQq ? "返回上一步" : "返回登录"}
              </button>
            </p>
          ) : null}
          {!showQq && config?.email_otp_available !== true && !bindingQq ? <p className="auth-local-note"><Lock size={13} aria-hidden="true" /><span>账户、资料和对话只保存在这台设备上，不是云端账号。</span></p> : null}
          <PublicSiteLinks links={authSupportLinks} label="登录帮助" />
        </form>}
        </div>
      </div>
    </AuthGateShell>
  );
}

function isAuthFormTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest("form, input, button, textarea, label, .auth-card, .auth-status-card"));
}

function suppressBackgroundDoubleClick(event: { target: EventTarget | null; preventDefault: () => void }) {
  if (isAuthFormTarget(event.target)) return;
  event.preventDefault();
}

const authSupportLinks = [
  { href: privacyPolicyHash, label: "隐私政策" },
  { href: publicFeedbackUrl, label: "帮助与反馈", external: true },
];

function AuthGateShell({ status = false, children }: { status?: boolean; children: ReactNode }) {
  return (
    <main className={status ? "auth-gate auth-gate-status" : "auth-gate"} onDoubleClick={suppressBackgroundDoubleClick}>
      <header className="auth-header">
        <div className="auth-brand">
          <h1 className="auth-wordmark" lang="en">
            <svg className="final-brand-icon" viewBox="-3 -2 59 31" aria-hidden="true" focusable="false">
              <defs>
                <linearGradient id="auth-brand-gradient">
                  <stop className="auth-brand-gradient-start" />
                  <stop className="auth-brand-gradient-end" offset="1" />
                </linearGradient>
              </defs>
              <path d="M28 12C21 4 13 3 7 8C-4 18 7 29 17 23L36 7C46-1 56 8 52 17C48 26 39 26 31 19"
                fill="none" stroke="url(#auth-brand-gradient)" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            TuanTuan
          </h1>
        </div>
        <nav className="auth-public-nav" aria-label="公共导航">
          <QqGroupEntry />
          <ThemeToggleButton className="auth-theme-toggle" icons={{ light: Moon, dark: Sun }} />
        </nav>
      </header>
      {!status ? <AuthFlowScene /> : null}
      {children}
      <PublicSiteFooter links={status ? authSupportLinks : undefined} />
    </main>
  );
}

function AuthStatus({ message, alert = false, onRetry }: { message: string; alert?: boolean; onRetry?: () => void }) {
  return (
    <AuthGateShell status>
      <div className="auth-status-card">
        <p role={alert ? "alert" : undefined}>{message}</p>
        {onRetry ? <button type="button" className="auth-status-retry" onClick={onRetry}>重新连接</button> : null}
      </div>
    </AuthGateShell>
  );
}
