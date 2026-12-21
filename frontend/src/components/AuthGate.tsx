import { FormEvent, KeyboardEvent, ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Eye, EyeOff, FolderKanban, KeyRound, Loader2, Lock, Mail, Moon, RefreshCw, ShieldCheck, Sparkles, Sun, Ticket, Wand2, X } from "lucide-react";
import qqConnectLogo from "./qq-connect-logo.png";
import { ApiError, createApiClient } from "../api/client";
import { COOKIE_SESSION_MARKER, SESSION_HEADER, supportsCookieSession } from "../api/sessionHeaders";
import { AuthUser, UpdateSession, validateAuthUser, validateSession } from "../features/auth/session";
import { useAuthSession } from "../features/auth/useAuthSession";
import { beginQq, canUseQq, clearQqReturn, finishQq, readQqReturn } from "../features/auth/qq";
import { privacyPolicyHash, publicFeedbackUrl } from "../routing";
import { BrandWordmark } from "./BrandWordmark";
import { AccountOnboardingModal } from "./AccountOnboardingModal";
import { AuthEmailInput } from "./AuthEmailInput";
import { AuthFlowScene } from "./AuthFlowScene";
import { OtpCodeInput } from "./OtpCodeInput";
import { PageLoading } from "./PageLoading";
import { readStorageItem, removeStorageItem, writeStorageItem } from "../storage";
import { PublicSiteFooter, PublicSiteLinks } from "./PublicSiteFooter";
import { QqGroupEntry } from "./QqGroupEntry";
import { ThemeToggleButton } from "./ThemeToggleButton";
import { PasswordGuidance } from "./PasswordGuidance";
import { legacyPasswordMaxLength, newPasswordError } from "../features/auth/passwordPolicy";
export type { AuthUser } from "../features/auth/session";
import "./auth-gate.css";

type AuthConfig = {
  enabled: boolean;
  setup_required: boolean;
  registration_open?: boolean;
  qq_enabled?: boolean;
  email_otp_available?: boolean;
  email_otp_captcha_required?: boolean;
  deployment_mode?: "local" | "hosted";
  invite_only?: boolean;
  turnstile_site_key?: string;
};
type FieldErrors = {
  email?: string;
  password?: string;
  passwordConfirmation?: string;
  code?: string;
  inviteCode?: string;
  policyAccepted?: string;
  resetToken?: string;
};
type LoginIssue = { kind: "credentials" | "unregistered" | "network" | "throttled" | "exists" | "generic"; message: string; field?: keyof FieldErrors; retryAfterSeconds?: number };
type ResetMode = "none" | "email" | "token";
type CaptchaSubmission = { id: string; code: string };
type EmailOtpModalStep = "closed" | "captcha" | "otp";

declare global {
  interface Window {
    turnstile?: {
      render: (container: HTMLElement, options: { sitekey: string; callback: (token: string) => void; "expired-callback"?: () => void; "error-callback"?: () => void }) => string;
      reset?: (widgetId: string) => void;
      remove?: (widgetId: string) => void;
    };
  }
}

const rememberedEmailKey = "tuantuan-remembered-email";
const onboardingDonePrefix = "tuantuan-onboarding-done:";
const emailResendDelayMs = 60_000;
const emailToastDurationMs = 3_000;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const qqBoundMessage = "QQ 已绑定，下次可用 QQ 登录此账户。";
const emailDomainTypos: Record<string, string> = {
  "qq.con": "qq.com", "qq.cm": "qq.com", "qq.cmo": "qq.com", "qq.vom": "qq.com", "qq.co": "qq.com", "q.com": "qq.com",
  "163.con": "163.com", "163.cm": "163.com", "163.cmo": "163.com", "163.co": "163.com",
  "126.con": "126.com", "126.cm": "126.com", "126.cmo": "126.com",
  "gamil.com": "gmail.com", "gmial.com": "gmail.com", "gmai.com": "gmail.com", "gmail.con": "gmail.com", "gmail.cm": "gmail.com", "gmail.cmo": "gmail.com", "gmal.com": "gmail.com",
  "outlok.com": "outlook.com", "outllok.com": "outlook.com", "outlook.con": "outlook.com", "outlook.cm": "outlook.com",
  "icoud.com": "icloud.com", "iclod.com": "icloud.com", "icloud.con": "icloud.com",
  "hotmial.com": "hotmail.com", "hotmal.com": "hotmail.com", "hotmail.con": "hotmail.com",
  "foxmial.com": "foxmail.com", "foxmail.con": "foxmail.com",
  "sina.con": "sina.com", "sina.cm": "sina.com",
  "yeah.nte": "yeah.net", "yeah.con": "yeah.net",
  "yaho.com": "yahoo.com", "yahoo.con": "yahoo.com",
};

function suggestEmailCorrection(rawEmail: string): string | null {
  const trimmed = rawEmail.trim();
  const parts = trimmed.split("@");
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (!local || /\s/.test(trimmed)) return null;
  const fixedDomain = emailDomainTypos[domain.toLowerCase()];
  if (!fixedDomain) return null;
  const corrected = `${local}@${fixedDomain}`;
  return corrected.length <= 320 ? corrected : null;
}

function readInitialResetToken(): string {
  const hash = window.location.hash;
  if (!hash.startsWith("#/reset-password")) return "";
  const queryIndex = hash.indexOf("?");
  if (queryIndex < 0) return "";
  const token = new URLSearchParams(hash.slice(queryIndex + 1)).get("token")?.trim() ?? "";
  if (token) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  return token;
}

function TurnstileWidget({ siteKey, resetNonce = 0, onToken }: { siteKey: string; resetNonce?: number; onToken: (token: string) => void }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | undefined>(undefined);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;

  useEffect(() => {
    if (!siteKey || !hostRef.current) return;
    let disposed = false;

    const mountWidget = () => {
      if (disposed || !hostRef.current || !window.turnstile) return;
      widgetIdRef.current = window.turnstile.render(hostRef.current, {
        sitekey: siteKey,
        callback: (token) => onTokenRef.current(token),
        "expired-callback": () => onTokenRef.current(""),
        "error-callback": () => onTokenRef.current(""),
      });
    };

    if (window.turnstile) {
      mountWidget();
    } else {
      const existing = document.querySelector<HTMLScriptElement>('script[data-tuantuan-turnstile="1"]');
      const script = existing ?? document.createElement("script");
      if (!existing) {
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        script.defer = true;
        script.dataset.tuantuanTurnstile = "1";
        document.head.appendChild(script);
      }
      script.addEventListener("load", mountWidget);
      return () => {
        disposed = true;
        script.removeEventListener("load", mountWidget);
        if (widgetIdRef.current && window.turnstile?.remove) window.turnstile.remove(widgetIdRef.current);
        widgetIdRef.current = undefined;
      };
    }

    return () => {
      disposed = true;
      if (widgetIdRef.current && window.turnstile?.remove) window.turnstile.remove(widgetIdRef.current);
      widgetIdRef.current = undefined;
    };
  }, [siteKey]);

  useEffect(() => {
    if (!resetNonce || !widgetIdRef.current) return;
    window.turnstile?.reset?.(widgetIdRef.current);
  }, [resetNonce]);

  return <div className="auth-turnstile-box" ref={hostRef} aria-label="人机验证" />;
}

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
  const { authenticated, restoring, restoreError, notice, logoutBusy, logoutError, retryRestore, logout, updateSession, acceptSession } = useAuthSession(apiBase, !showingPublicPage || completingQq, completingQq);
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
  const authFormRef = useRef<HTMLFormElement>(null);
  const autoSubmitTimerRef = useRef<number>(0);
  const lastAutoSubmittedCodeRef = useRef("");
  const shakeTimerRef = useRef<number>(0);
  const [shakingField, setShakingField] = useState<string | null>(null);
  const [capsLockOn, setCapsLockOn] = useState(false);
  const focusAfterSubmit = useRef<keyof FieldErrors | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const emailInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);
  const passwordConfirmationRef = useRef<HTMLInputElement>(null);
  const qqChoiceHeadingRef = useRef<HTMLHeadingElement>(null);
  const initialResetToken = useRef(readInitialResetToken());
  const [resetMode, setResetMode] = useState<ResetMode>(() => (initialResetToken.current ? "token" : "none"));
  const [resetToken, setResetToken] = useState(() => initialResetToken.current);
  const [resetCodeSent, setResetCodeSent] = useState(false);
  const [resetNotice, setResetNotice] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [policyAccepted, setPolicyAccepted] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileResetNonce, setTurnstileResetNonce] = useState(0);
  const [enrollmentTicket, setEnrollmentTicket] = useState<string | null>(null);
  const [enrollStep, setEnrollStep] = useState<"banner" | "code" | "done">("banner");
  const [enrollCode, setEnrollCode] = useState("");
  const [enrollBusy, setEnrollBusy] = useState(false);
  const [enrollError, setEnrollError] = useState("");
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [emailOtpModalStep, setEmailOtpModalStep] = useState<EmailOtpModalStep>("closed");
  const [captchaResendMode, setCaptchaResendMode] = useState(false);
  const [captchaId, setCaptchaId] = useState("");
  const [captchaImage, setCaptchaImage] = useState("");
  const [captchaCode, setCaptchaCode] = useState("");
  const [captchaLoading, setCaptchaLoading] = useState(false);
  const [captchaError, setCaptchaError] = useState("");
  const captchaInputRef = useRef<HTMLInputElement>(null);
  const captchaTriggerRef = useRef<HTMLElement | null>(null);
  const captchaRequestIdRef = useRef(0);
  const otpModalFormRef = useRef<HTMLFormElement>(null);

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

  useLayoutEffect(() => {
    if (busy || !focusAfterSubmit.current) return;
    const field = focusAfterSubmit.current;
    focusAfterSubmit.current = null;
    const inputs: Partial<Record<keyof FieldErrors, { current: HTMLInputElement | null }>> = {
      email: emailInputRef,
      password: passwordInputRef,
      passwordConfirmation: passwordConfirmationRef,
      code: codeInputRef,
    };
    inputs[field]?.current?.focus();
  }, [busy]);

  useEffect(() => {
    const onHashChange = () => {
      const nextToken = readInitialResetToken();
      if (!nextToken) return;
      closeEmailOtpModal(false);
      setResetToken(nextToken);
      setResetMode("token");
      setResetCodeSent(false);
      setResetNotice("");
      setError("");
      setFieldErrors({});
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (token || restoring || showingPublicPage || (completingQq && !qqConfirmation)) return;
    const controller = new AbortController();
    let cancelled = false;
    void createApiClient(apiBase)<AuthConfig>("/auth/config", { signal: controller.signal })
      .then((next) => {
        if (cancelled) return;
        setConfig(next);
        if (!chosenMode.current) {
          setRegistering(Boolean(next.setup_required && next.registration_open !== false));
        }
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
  }, [apiBase, token, bootNonce, completingQq, qqConfirmation, restoring, showingPublicPage]);

  useEffect(() => {
    if (!showingPublicPage) return;
    closeEmailOtpModal(false);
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
    closeEmailOtpModal(false);
    setBusy(false);
    setUseEmailCode(false);
    setCodeRequested(false);
    setResendUntil(0);
    setCode("");
    setPendingCreation(false);
    return () => {
      submitController.current?.abort();
      submitController.current = null;
      window.clearTimeout(autoSubmitTimerRef.current);
      window.clearTimeout(shakeTimerRef.current);
    };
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

  useEffect(() => {
    if (emailOtpModalStep === "closed") return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (busy) return;
      if (emailOtpModalStep === "captcha") dismissCaptchaStep();
      else closeEmailOtpModal(true);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [emailOtpModalStep, busy, captchaResendMode, codeRequested]);

  function triggerShake(field: string) {
    window.clearTimeout(shakeTimerRef.current);
    setShakingField(null);
    requestAnimationFrame(() => {
      setShakingField(field);
      shakeTimerRef.current = window.setTimeout(() => setShakingField(null), 360);
    });
  }

  function syncCapsLock(event: KeyboardEvent<HTMLInputElement>) {
    if (typeof event.getModifierState === "function") {
      setCapsLockOn(event.getModifierState("CapsLock"));
    }
  }

  function switchMode(next: boolean) {
    window.clearTimeout(autoSubmitTimerRef.current);
    lastAutoSubmittedCodeRef.current = "";
    setCapsLockOn(false);
    chosenMode.current = true;
    setResetMode("none");
    setResetNotice("");
    setRegistering(next);
    switchLoginMethod(false);
    setPendingCreation(false);
    setFieldErrors(next && email ? { email: validateEmail(email, true) } : {});
    setQqNotice(null);
  }

  function openResetMode(mode: Exclude<ResetMode, "none">) {
    closeEmailOtpModal(false);
    window.clearTimeout(autoSubmitTimerRef.current);
    lastAutoSubmittedCodeRef.current = "";
    setCapsLockOn(false);
    setResetMode(mode);
    setResetCodeSent(false);
    setResetNotice("");
    setCode("");
    setPassword("");
    setPasswordConfirmation("");
    setPasswordVisible(false);
    setResendUntil(0);
    setFieldErrors({});
    setError("");
    setErrorKind("");
  }

  function switchLoginMethod(next: boolean) {
    closeEmailOtpModal(false);
    window.clearTimeout(autoSubmitTimerRef.current);
    lastAutoSubmittedCodeRef.current = "";
    setCapsLockOn(false);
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
    if (config?.registration_open === false) {
      setQqNotice({ message: "当前已关闭新用户注册，请登录已有账号绑定。", error: true });
      return;
    }
    if (config?.invite_only && !inviteCode.trim()) {
      setFieldErrors({ inviteCode: "请输入邀请码" });
      return;
    }
    if (config?.turnstile_site_key && !turnstileToken) {
      setQqNotice({ message: "请先完成人机验证", error: true });
      return;
    }
    const controller = new AbortController();
    submitController.current = controller;
    setBusy(true);
    setQqNotice(null);
    try {
      const payload = await finishQq(
        apiBase,
        undefined,
        {
          action: "create",
          confirmation: qqConfirmation,
          ...(inviteCode.trim() ? { invite_code: inviteCode.trim() } : {}),
          ...(turnstileToken ? { turnstile_token: turnstileToken } : {}),
        },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        const next = validateSession(payload, cookie);
        if ((!next.user.display_name || next.user.display_name === "QQ 用户") && !readStorageItem(`${onboardingDonePrefix}${next.user.email}`)) {
          setShowOnboarding(true);
        }
        dismissQqReturn();
        acceptSessionRef.current(next);
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        if (config?.turnstile_site_key) {
          setTurnstileToken("");
          setTurnstileResetNonce((n) => n + 1);
        }
        setQqNotice({ message: reason instanceof Error ? reason.message : "无法创建账号，请重新授权 QQ。", error: true });
      }
    } finally {
      if (submitController.current === controller) submitController.current = null;
      if (!controller.signal.aborted) {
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

  async function loadCaptcha(clearInput = true, preserveError = false) {
    const requestId = ++captchaRequestIdRef.current;
    setCaptchaLoading(true);
    if (!preserveError) setCaptchaError("");
    if (clearInput) setCaptchaCode("");
    try {
      const fetchJson = createApiClient(apiBase);
      const challenge = await fetchJson<{ captcha_id: string; image: string }>("/auth/captcha");
      if (captchaRequestIdRef.current !== requestId) return;
      setCaptchaId(challenge.captcha_id);
      setCaptchaImage(challenge.image);
      requestAnimationFrame(() => captchaInputRef.current?.focus());
    } catch (reason) {
      if (captchaRequestIdRef.current !== requestId) return;
      setCaptchaId("");
      setCaptchaImage("");
      setCaptchaError(reason instanceof Error ? reason.message : "图形验证码加载失败，请点击刷新重试");
    } finally {
      if (captchaRequestIdRef.current === requestId) setCaptchaLoading(false);
    }
  }

  function openCaptchaModal(resend: boolean) {
    if (emailOtpModalStep === "closed") {
      captchaTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    setCaptchaResendMode(resend);
    setEmailOtpModalStep("captcha");
    void loadCaptcha(true);
  }

  function closeEmailOtpModal(restoreFocus = true) {
    captchaRequestIdRef.current += 1;
    window.clearTimeout(autoSubmitTimerRef.current);
    setEmailOtpModalStep("closed");
    setCaptchaLoading(false);
    setCaptchaError("");
    setCaptchaCode("");
    if (restoreFocus) {
      requestAnimationFrame(() => captchaTriggerRef.current?.focus());
    }
  }

  function dismissCaptchaStep() {
    if (captchaResendMode && codeRequested) {
      captchaRequestIdRef.current += 1;
      setCaptchaLoading(false);
      setCaptchaError("");
      setCaptchaCode("");
      setEmailOtpModalStep("otp");
      requestAnimationFrame(() => codeInputRef.current?.focus());
      return;
    }
    closeEmailOtpModal(true);
  }

  function submitCaptchaModal(event: FormEvent) {
    event.preventDefault();
    if (busy || captchaLoading) return;
    const trimmedCode = captchaCode.trim().toUpperCase();
    if (!captchaId) {
      setCaptchaError("图形验证码未就绪，请点击刷新重试");
      return;
    }
    if (!trimmedCode) {
      setCaptchaError("请输入图形验证码");
      captchaInputRef.current?.focus();
      return;
    }
    void submit(event, captchaResendMode, { id: captchaId, code: trimmedCode });
  }

  async function submit(event: FormEvent, resend = false, captcha?: CaptchaSubmission) {
    event.preventDefault();
    if (busy || qqBusy || submitController.current || cooldown) return;
    if (emailOtp && codeRequested && !resend && emailOtpModalStep === "closed") {
      captchaTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setError("");
      setErrorKind("");
      setFieldErrors((current) => ({ ...current, code: undefined }));
      setEmailOtpModalStep("otp");
      requestAnimationFrame(() => codeInputRef.current?.focus());
      return;
    }
    const requestingCode = emailOtp && (!codeRequested || resend);
    if (requestingCode && resendSeconds > 0) return;
    const normalizedEmail = email.trim().toLowerCase();
    const hostedMode = config?.deployment_mode === "hosted";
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
    if (creating && !emailOtp && hostedMode && !policyAccepted) {
      nextFields.policyAccepted = "请先阅读并同意隐私政策";
    }
    if (creating && !emailOtp && config?.invite_only && !inviteCode.trim()) {
      nextFields.inviteCode = "请输入邀请码";
    }
    setFieldErrors(nextFields);
    const firstInvalid = Object.keys(nextFields)[0];
    if (firstInvalid) {
      setError("");
      triggerShake(firstInvalid);
      focusFirstInvalid(nextFields);
      return;
    }
    if (creating && !emailOtp && config?.turnstile_site_key && !turnstileToken) {
      setError("请先完成人机验证");
      return;
    }
    if (requestingCode && config?.email_otp_captcha_required === true && !captcha) {
      setError("");
      setErrorKind("");
      openCaptchaModal(resend);
      return;
    }
    if (emailOtp && !requestingCode) {
      window.clearTimeout(autoSubmitTimerRef.current);
      lastAutoSubmittedCodeRef.current = code.trim();
    }
    const controller = new AbortController();
    submitController.current = controller;
    setBusy(true);
    setRequestingEmailCode(requestingCode);
    setError("");
    setErrorKind("");
    setResetNotice("");
    try {
      const fetchJson = createApiClient(apiBase);
      const options = { method: "POST", signal: controller.signal };
      if (requestingCode) {
        await fetchJson<{ ok: true }>("/auth/email-otp/login/request", {
          ...options,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: normalizedEmail,
            ...(captcha ? { captcha_id: captcha.id, captcha_code: captcha.code } : {}),
          })
        });
        if (controller.signal.aborted) return;
        captchaRequestIdRef.current += 1;
        setCaptchaLoading(false);
        setCaptchaError("");
        setCaptchaCode("");
        if (emailOtpModalStep === "closed") {
          captchaTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        const acceptedAt = Date.now();
        setNow(acceptedAt);
        setResendUntil(acceptedAt + emailResendDelayMs);
        setCodeRequested(true);
        setEmailOtpModalStep("otp");
        focusAfterSubmit.current = "code";
        return;
      }
      const endpoint = emailOtp ? "/auth/email-otp/login/verify" : creating ? "/auth/register" : "/auth/login";
      const requestBody = emailOtp
        ? {
            email: normalizedEmail,
            code: code.trim(),
            ...(rememberEmail ? { remember_me: true } : {}),
            ...(inviteCode.trim() ? { invite_code: inviteCode.trim() } : {}),
          }
        : creating
          ? {
              email: normalizedEmail,
              password,
              ...(rememberEmail ? { remember_me: true } : {}),
              ...(inviteCode.trim() ? { invite_code: inviteCode.trim() } : {}),
              ...(turnstileToken ? { turnstile_token: turnstileToken } : {}),
            }
          : {
              email: normalizedEmail,
              password,
              ...(rememberEmail ? { remember_me: true } : {}),
            };
      const payload = await fetchJson(endpoint, {
        ...options,
        headers: { "Content-Type": "application/json", ...(cookie && { [SESSION_HEADER]: COOKIE_SESSION_MARKER }) },
        body: JSON.stringify(requestBody)
      });
      if (controller.signal.aborted) return;
      let next = validateSession(payload, cookie);
      const rawTicket = (payload as { email_otp_enrollment_ticket?: unknown })?.email_otp_enrollment_ticket;
      setEnrollmentTicket(typeof rawTicket === "string" && rawTicket ? rawTicket : null);
      setEnrollStep("banner");
      setEnrollCode("");
      setEnrollError("");
      const createdAccount = creating || (payload as { account_created?: boolean })?.account_created === true;
      if (createdAccount && !next.user.display_name && !readStorageItem(`${onboardingDonePrefix}${next.user.email}`)) {
        setShowOnboarding(true);
      }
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
      closeEmailOtpModal(false);
      acceptSession(next);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (creating && !emailOtp && config?.turnstile_site_key) {
        setTurnstileToken("");
        setTurnstileResetNonce((n) => n + 1);
      }
      if (emailOtp) {
        const message = reason instanceof Error ? reason.message : "邮箱验证码登录失败，请重试。";
        if (requestingCode && captcha && reason instanceof ApiError && reason.status === 400) {
          setCaptchaError(message);
          void loadCaptcha(true, true);
          return;
        }
        if (requestingCode) {
          if (captchaResendMode && codeRequested) {
            setEmailOtpModalStep("otp");
          } else if (captcha) {
            closeEmailOtpModal(false);
          }
        }
        setError(message);
        if (reason instanceof ApiError && reason.retryAfterSeconds) {
          setCooldownUntil(Date.now() + reason.retryAfterSeconds * 1000);
        }
        const targetField = requestingCode && !codeRequested ? "email" : "code";
        triggerShake(targetField);
        focusAfterSubmit.current = targetField;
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
      if (issue.field) triggerShake(issue.field);
      focusAfterSubmit.current = issue.field ?? null;
    } finally {
      if (submitController.current === controller) submitController.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function submitReset(event: FormEvent, resend = false) {
    event.preventDefault();
    if (busy || submitController.current || cooldown) return;
    const requestingResetCode = resetMode === "email" && (!resetCodeSent || resend);
    if (requestingResetCode && resendSeconds > 0) return;

    const nextFields: FieldErrors = {};
    if (resetMode === "email") {
      const emailErr = validateEmail(email, true);
      if (emailErr) nextFields.email = emailErr;
      if (!requestingResetCode) {
        if (!/^\d{6}$/.test(code.trim())) nextFields.code = "请输入 6 位数字验证码";
        if (!password) nextFields.password = "请输入新密码";
        else {
          const pwErr = newPasswordError(password, email);
          if (pwErr) nextFields.password = pwErr;
        }
        if (!passwordConfirmation) nextFields.passwordConfirmation = "请再次输入新密码";
        else if (password.normalize("NFC") !== passwordConfirmation.normalize("NFC")) nextFields.passwordConfirmation = "两次输入的密码不一致";
      }
    } else if (resetMode === "token") {
      if (!resetToken.trim()) nextFields.resetToken = "请输入管理员生成的重置口令";
      if (!password) nextFields.password = "请输入新密码";
      else {
        const pwErr = newPasswordError(password, "");
        if (pwErr) nextFields.password = pwErr;
      }
      if (!passwordConfirmation) nextFields.passwordConfirmation = "请再次输入新密码";
      else if (password.normalize("NFC") !== passwordConfirmation.normalize("NFC")) nextFields.passwordConfirmation = "两次输入的密码不一致";
    }
    setFieldErrors(nextFields);
    const firstResetInvalid = Object.keys(nextFields)[0];
    if (firstResetInvalid) {
      setError("");
      triggerShake(firstResetInvalid);
      focusFirstInvalid(nextFields);
      return;
    }

    const controller = new AbortController();
    submitController.current = controller;
    setBusy(true);
    setRequestingEmailCode(requestingResetCode);
    setError("");
    try {
      const fetchJson = createApiClient(apiBase);
      if (requestingResetCode) {
        await fetchJson<{ ok: true }>("/auth/password-reset/request", {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: email.trim().toLowerCase() }),
        });
        if (controller.signal.aborted) return;
        const acceptedAt = Date.now();
        setNow(acceptedAt);
        setResendUntil(acceptedAt + emailResendDelayMs);
        setResetCodeSent(true);
        focusAfterSubmit.current = "code";
        return;
      }
      if (resetMode === "email") {
        await fetchJson<{ ok: true }>("/auth/password-reset/confirm", {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: email.trim().toLowerCase(),
            code: code.trim(),
            new_password: password,
          }),
        });
      } else {
        await fetchJson<{ ok: true }>("/auth/password-reset/token", {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            token: resetToken.trim(),
            new_password: password,
          }),
        });
      }
      if (controller.signal.aborted) return;
      setResetMode("none");
      setResetCodeSent(false);
      setResetToken("");
      setCode("");
      setPassword("");
      setPasswordConfirmation("");
      setPasswordVisible(false);
      setUseEmailCode(false);
      setRegistering(false);
      setFieldErrors({});
      setResetNotice("密码已重置，请使用新密码登录。");
      if (window.location.hash.startsWith("#/reset-password")) {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
    } catch (reason) {
      if (controller.signal.aborted) return;
      setError(reason instanceof Error ? reason.message : "重置密码失败，请重试。");
      triggerShake(resetMode === "token" ? "resetToken" : resetCodeSent ? "code" : "email");
    } finally {
      if (submitController.current === controller) submitController.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function requestEnrollmentFromBanner() {
    if (!authenticated || !enrollmentTicket || enrollBusy) return;
    setEnrollBusy(true);
    setEnrollError("");
    try {
      await createApiClient(apiBase, authenticated.token)("/auth/email-otp/enable/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enrollment_ticket: enrollmentTicket }),
      });
      setEnrollStep("code");
    } catch (reason) {
      setEnrollError(reason instanceof Error ? reason.message : "发送验证码失败");
    } finally {
      setEnrollBusy(false);
    }
  }

  async function confirmEnrollmentFromBanner(event: FormEvent) {
    event.preventDefault();
    if (!authenticated || enrollBusy) return;
    if (!/^\d{6}$/.test(enrollCode.trim())) {
      setEnrollError("请输入 6 位数字验证码");
      return;
    }
    setEnrollBusy(true);
    setEnrollError("");
    try {
      await createApiClient(apiBase, authenticated.token)("/auth/email-otp/enable/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: enrollCode.trim() }),
      });
      updateSession(authenticated.token, { ...authenticated.user, email_verified: true });
      setEnrollStep("done");
      setEnrollmentTicket(null);
    } catch (reason) {
      setEnrollError(reason instanceof Error ? reason.message : "验证码无效或已过期");
    } finally {
      setEnrollBusy(false);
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
      {enrollmentTicket && enrollStep !== "done" ? (
        <div className="auth-enroll-banner" role="region" aria-label="快捷启用邮箱验证码">
          {enrollStep === "banner" ? (
            <>
              <span>开启邮箱验证码登录，下次免输密码即可登录 <strong>{authenticated.user.email}</strong></span>
              <div className="auth-enroll-actions">
                <button type="button" className="auth-enroll-primary" disabled={enrollBusy} onClick={() => void requestEnrollmentFromBanner()}>
                  {enrollBusy ? "发送中…" : "一键开通"}
                </button>
                <button type="button" disabled={enrollBusy} onClick={() => setEnrollmentTicket(null)}>暂不开通</button>
              </div>
            </>
          ) : (
            <form className="auth-enroll-form" onSubmit={(event) => void confirmEnrollmentFromBanner(event)}>
              <label htmlFor="auth-banner-enroll-code">输入发往 {authenticated.user.email} 的 6 位验证码</label>
              <input
                id="auth-banner-enroll-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="6 位数字"
                value={enrollCode}
                disabled={enrollBusy}
                onChange={(event) => { setEnrollCode(event.target.value); setEnrollError(""); }}
              />
              <button type="submit" className="auth-enroll-primary" disabled={enrollBusy}>
                {enrollBusy ? "确认中…" : "确认开通"}
              </button>
              <button type="button" disabled={enrollBusy} onClick={() => setEnrollmentTicket(null)}>关闭</button>
            </form>
          )}
          {enrollError ? <span className="auth-enroll-error" role="alert">{enrollError}</span> : null}
        </div>
      ) : null}
      {showOnboarding ? (
        <AccountOnboardingModal
          apiBase={apiBase}
          accessToken={token}
          user={authenticated.user}
          onUpdated={(nextUser) => updateSession(token, nextUser)}
          onDismiss={() => {
            writeStorageItem(`${onboardingDonePrefix}${authenticated.user.email}`, "1");
            setShowOnboarding(false);
          }}
        />
      ) : null}
      {children(token, () => { setQqNotice(null); setEnrollmentTicket(null); setShowOnboarding(false); void logout(); }, authenticated.user, updateSession)}
    </>;
  }
  const choosingQq = Boolean(qqConfirmation && !bindingQq);
  if (!qqConfirmation && error && !config) {
    return <AuthStatus message={error} alert onRetry={() => { setError(""); setBootNonce((value) => value + 1); }} />;
  }
  if (!qqConfirmation && !config) return <AuthStatus message="正在连接登录服务…" />;
  const showQq = typeof config?.qq_enabled === "boolean" && canUseQq(apiBase) && !config.setup_required;
  const qqEnabled = showQq && config?.qq_enabled === true;
  const hostedMode = config?.deployment_mode === "hosted";
  const showModeButtons = !bindingQq && !pendingCreation && config?.registration_open !== false;
  const confirmMismatch = Boolean((registering || resetMode !== "none") && passwordConfirmation && password.normalize("NFC") !== passwordConfirmation.normalize("NFC"));
  const livePasswordError = (creating || (resetMode === "email" && resetCodeSent) || resetMode === "token") && password
    ? newPasswordError(password, resetMode === "token" ? "" : email)
    : undefined;
  const confirmMatched = Boolean((registering || resetMode !== "none") && password && passwordConfirmation && !confirmMismatch && !livePasswordError);
  const emailCorrection = !fieldErrors.email ? suggestEmailCorrection(email) : null;
  const handleResetEmailChange = (nextEmail: string) => {
    setEmail(nextEmail);
    setResetCodeSent(false);
    setResendUntil(0);
    setCode("");
    setError("");
    setFieldErrors({ email: validateEmail(nextEmail, true) });
  };
  const handlePrimaryEmailChange = (nextEmail: string) => {
    setEmail(nextEmail);
    if (emailOtp) {
      closeEmailOtpModal(false);
      window.clearTimeout(autoSubmitTimerRef.current);
      lastAutoSubmittedCodeRef.current = "";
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
  };
  const title = bindingQq ? "登录已有账号" : creating ? (qqEnabled ? "创建团团账户" : "创建本地账户") : "欢迎登录";
  const submitLabel = emailOtp ? (codeRequested ? "输入邮箱验证码" : "获取验证码") : bindingQq ? "登录并绑定 QQ" : pendingCreation ? "创建并登录" : registering ? "创建账号" : "登录";
  const submittingForm = busy && !(emailOtp && codeRequested && requestingEmailCode);
  const submittingLabel = emailOtp && (!codeRequested || requestingEmailCode) ? "正在发送…" : bindingQq ? "正在登录并绑定…" : creating ? "正在创建…" : "正在登录…";
  return (
    <AuthGateShell>
      <div className="auth-layout">
        <div className="auth-welcome">
          <span className="auth-welcome-badge">
            <span className="auth-welcome-badge-dot" aria-hidden="true" />
            智能工作伙伴
          </span>
          <p className="auth-welcome-title">欢迎回到 <strong lang="en"><BrandWordmark /></strong></p>
          <p className="auth-welcome-copy">让创造与灵感，自然流动</p>
          <ul className="auth-welcome-highlights" aria-label="核心能力">
            <li>
              <span className="auth-highlight-icon" aria-hidden="true"><Sparkles size={16} /></span>
              <span className="auth-highlight-copy">
                <strong>深度对话与联网研究</strong>
                <small>实时溯源检索，复杂思路清晰展开</small>
              </span>
            </li>
            <li>
              <span className="auth-highlight-icon" aria-hidden="true"><FolderKanban size={16} /></span>
              <span className="auth-highlight-copy">
                <strong>个人资料库与知识沉淀</strong>
                <small>私有文档随查随用，上下文秒级联动</small>
              </span>
            </li>
            <li>
              <span className="auth-highlight-icon" aria-hidden="true"><Wand2 size={16} /></span>
              <span className="auth-highlight-copy">
                <strong>多模态创作与文档协作</strong>
                <small>图文排版与灵感草稿一站式完成</small>
              </span>
            </li>
          </ul>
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
          {config?.registration_open !== false ? (
            <>
              {config?.invite_only ? (
                <div className="auth-field">
                  <span className="auth-field-with-icon">
                    <Ticket className="auth-field-icon" size={20} aria-hidden="true" />
                    <input
                      id="auth-qq-invite-code"
                      type="text"
                      name="invite_code"
                      placeholder="请输入邀请码"
                      value={inviteCode}
                      disabled={busy}
                      aria-invalid={Boolean(fieldErrors.inviteCode)}
                      onChange={(event) => {
                        setInviteCode(event.target.value);
                        if (fieldErrors.inviteCode) setFieldErrors((current) => ({ ...current, inviteCode: undefined }));
                      }}
                    />
                    <label className="auth-floating-label" htmlFor="auth-qq-invite-code">邀请码</label>
                  </span>
                  {fieldErrors.inviteCode ? <small className="auth-field-error" role="alert">{fieldErrors.inviteCode}</small> : null}
                </div>
              ) : null}
              {config?.turnstile_site_key ? (
                <TurnstileWidget siteKey={config.turnstile_site_key} resetNonce={turnstileResetNonce} onToken={setTurnstileToken} />
              ) : null}
              <button className="auth-submit auth-secondary-button" type="button" disabled={busy} onClick={() => void createQqAccount()}>
                {busy ? <><Loader2 className="auth-submit-spinner" size={17} aria-hidden="true" />正在创建…</> : "创建新账号"}
              </button>
            </>
          ) : (
            <p className="auth-notice" role="status">当前已关闭新用户注册，请登录已有团团账号并绑定。</p>
          )}
          {qqNotice ? <p className={qqNotice.error ? "auth-error" : "auth-notice"} role={qqNotice.error ? "alert" : "status"}>{qqNotice.message}</p> : null}
          <p className="auth-mode-switch"><button type="button" disabled={busy} onClick={dismissQqReturn}>返回登录</button></p>
          <PublicSiteLinks links={authSupportLinks} label="登录帮助" />
        </section> : resetMode !== "none" ? (
          <form className="auth-card" onSubmit={(event) => void submitReset(event)} noValidate aria-busy={busy} aria-labelledby="auth-reset-title">
            <h2 className="auth-form-title" id="auth-reset-title">重置登录密码</h2>
            <p className="auth-qq-description">
              {resetMode === "email"
                ? (resetCodeSent ? "请输入邮箱收到的 6 位验证码并设置新密码。" : "输入已验证的登录邮箱，我们将发送 6 位重置密码验证码；未验证邮箱请联系管理员获取重置口令。")
                : "输入管理员为你生成的一次性重置口令，并设置新的登录密码。"}
            </p>
            <div className="auth-fields">
              {resetMode === "email" ? (
                <div className={shakingField === "email" ? "auth-field is-shaking" : "auth-field"}>
                  <div className="auth-field-with-icon">
                    <Mail className="auth-field-icon" size={20} aria-hidden="true" />
                    <AuthEmailInput
                      inputRef={emailInputRef}
                      registering
                      value={email}
                      disabled={busy}
                      error={fieldErrors.email}
                      onChange={handleResetEmailChange}
                    />
                  </div>
                  {emailCorrection ? (
                    <p className="auth-email-typo">
                      是否想输入{" "}
                      <button type="button" disabled={busy} onClick={() => { handleResetEmailChange(emailCorrection); emailInputRef.current?.focus(); }}>
                        {emailCorrection}
                      </button>
                      ？
                    </p>
                  ) : null}
                  {fieldErrors.email ? <small id="auth-email-error" className="auth-field-error">{fieldErrors.email}</small> : null}
                </div>
              ) : (
                <div className={shakingField === "resetToken" ? "auth-field is-shaking" : "auth-field"}>
                  <span className="auth-field-with-icon">
                    <KeyRound className="auth-field-icon" size={20} aria-hidden="true" />
                    <input
                      id="auth-reset-token"
                      type="text"
                      name="reset_token"
                      placeholder="请输入一次性重置口令"
                      value={resetToken}
                      disabled={busy}
                      aria-invalid={Boolean(fieldErrors.resetToken)}
                      aria-describedby={fieldErrors.resetToken ? "auth-reset-token-error" : undefined}
                      onChange={(event) => {
                        setResetToken(event.target.value);
                        setError("");
                        if (fieldErrors.resetToken) setFieldErrors((current) => ({ ...current, resetToken: undefined }));
                      }}
                    />
                    <label className="auth-floating-label" htmlFor="auth-reset-token">重置口令</label>
                  </span>
                  {fieldErrors.resetToken ? <small id="auth-reset-token-error" className="auth-field-error" role="alert">{fieldErrors.resetToken}</small> : null}
                </div>
              )}
              {(resetMode === "email" && resetCodeSent) ? (
                <div className={shakingField === "code" ? "auth-field is-shaking" : "auth-field"}>
                  <span className="auth-field-with-icon auth-field-otp">
                    <OtpCodeInput
                      id="auth-reset-code"
                      inputRef={codeInputRef}
                      value={code}
                      disabled={busy}
                      invalid={Boolean(fieldErrors.code)}
                      describedBy={fieldErrors.code ? "auth-reset-code-error" : undefined}
                      onChange={(nextCode) => {
                        setCode(nextCode);
                        setError("");
                        if (fieldErrors.code) setFieldErrors((current) => ({ ...current, code: undefined }));
                        if (/^\d{6}$/.test(nextCode.trim()) && !password) {
                          passwordInputRef.current?.focus();
                        }
                      }}
                    />
                    <label className="auth-visually-hidden" htmlFor="auth-reset-code">重置验证码</label>
                  </span>
                  {fieldErrors.code ? <small id="auth-reset-code-error" className="auth-field-error" role="alert">{fieldErrors.code}</small> : null}
                </div>
              ) : null}
              {(resetMode === "token" || (resetMode === "email" && resetCodeSent)) ? (
                <>
                  <div className={shakingField === "password" ? "auth-field is-shaking" : "auth-field"}>
                    <span className="auth-password-field auth-field-with-icon">
                      <Lock className="auth-field-icon" size={20} aria-hidden="true" />
                      <input
                        id="auth-reset-password"
                        ref={passwordInputRef}
                        type={passwordVisible ? "text" : "password"}
                        autoComplete="new-password"
                        placeholder="设置新密码"
                        value={password}
                        disabled={busy}
                        aria-invalid={Boolean(fieldErrors.password || livePasswordError)}
                        aria-describedby={["auth-reset-password-guidance", fieldErrors.password ? "auth-reset-password-error" : ""].filter(Boolean).join(" ") || undefined}
                        onKeyDown={syncCapsLock}
                        onKeyUp={syncCapsLock}
                        onBlur={() => setCapsLockOn(false)}
                        onChange={(event) => {
                          setPassword(event.target.value);
                          if (fieldErrors.password) setFieldErrors((current) => ({ ...current, password: undefined }));
                        }}
                      />
                      <label className="auth-floating-label" htmlFor="auth-reset-password">新密码</label>
                      <button
                        className="auth-show-password"
                        type="button"
                        aria-label={passwordVisible ? "隐藏密码" : "显示密码"}
                        aria-pressed={passwordVisible}
                        disabled={busy}
                        onClick={() => setPasswordVisible((visible) => !visible)}
                      >
                        {passwordVisible ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                      </button>
                    </span>
                    {capsLockOn ? (
                      <small className="auth-caps-warning" aria-live="polite">
                        <AlertTriangle size={13} aria-hidden="true" />
                        已开启大写锁定
                      </small>
                    ) : null}
                    <PasswordGuidance password={password} email={resetMode === "token" ? "" : email} id="auth-reset-password-guidance" />
                    {fieldErrors.password ? <small id="auth-reset-password-error" className="auth-field-error" role="alert">{fieldErrors.password}</small> : null}
                  </div>
                  <div className={shakingField === "passwordConfirmation" ? "auth-field is-shaking" : "auth-field"}>
                    <span className="auth-password-field auth-field-with-icon">
                      <Lock className="auth-field-icon" size={20} aria-hidden="true" />
                      <input
                        id="auth-reset-password-confirm"
                        ref={passwordConfirmationRef}
                        type={passwordVisible ? "text" : "password"}
                        autoComplete="new-password"
                        placeholder="再次输入新密码"
                        value={passwordConfirmation}
                        disabled={busy}
                        aria-invalid={Boolean(fieldErrors.passwordConfirmation || confirmMismatch)}
                        onKeyDown={syncCapsLock}
                        onKeyUp={syncCapsLock}
                        onBlur={() => setCapsLockOn(false)}
                        onChange={(event) => {
                          setPasswordConfirmation(event.target.value);
                          if (fieldErrors.passwordConfirmation) setFieldErrors((current) => ({ ...current, passwordConfirmation: undefined }));
                        }}
                      />
                      <label className="auth-floating-label" htmlFor="auth-reset-password-confirm">确认新密码</label>
                      {confirmMatched ? (
                        <span className="auth-confirm-match" aria-label="两次输入的密码一致" title="两次输入的密码一致">
                          <Check size={15} aria-hidden="true" />
                        </span>
                      ) : null}
                    </span>
                    {fieldErrors.passwordConfirmation || confirmMismatch ? (
                      <small className="auth-field-error">{fieldErrors.passwordConfirmation || "两次输入的密码不一致"}</small>
                    ) : null}
                  </div>
                </>
              ) : null}
            </div>
            {resetMode === "email" && resetCodeSent ? (
              <div className="auth-utilities">
                <span />
                <span className="auth-mode-switch">
                  <button
                    type="button"
                    disabled={busy || resendSeconds > 0}
                    onClick={(event) => void submitReset(event, true)}
                  >
                    {busy && requestingEmailCode ? "发送中…" : resendSeconds ? `${resendSeconds} 秒后可重发` : "重新发送验证码"}
                  </button>
                </span>
              </div>
            ) : null}
            {error ? <p className="auth-error" role="alert"><span>{error}</span></p> : null}
            <button className="auth-submit" type="submit" disabled={busy || cooldown > 0} aria-busy={busy}>
              {busy ? <Loader2 className="auth-submit-spinner" size={17} aria-hidden="true" /> : null}
              {resetMode === "email" && !resetCodeSent
                ? (busy ? "正在发送…" : "获取重置验证码")
                : (busy ? "正在重置…" : "确认重置密码")}
            </button>
            <p className="auth-mode-switch">
              {resetMode === "email" ? (
                <>
                  <button type="button" disabled={busy} onClick={() => openResetMode("token")}>使用管理员重置口令</button>
                  {" · "}
                </>
              ) : config?.email_otp_available ? (
                <>
                  <button type="button" disabled={busy} onClick={() => openResetMode("email")}>改用邮箱验证码重置</button>
                  {" · "}
                </>
              ) : null}
              <button type="button" disabled={busy} onClick={() => switchMode(false)}>返回登录</button>
            </p>
            <PublicSiteLinks links={authSupportLinks} label="登录帮助" />
          </form>
        ) : <form ref={authFormRef} className="auth-card" onSubmit={(event) => void submit(event)} noValidate aria-busy={busy} aria-labelledby="auth-form-title">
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
          {resetNotice ? <p className="auth-notice" role="status">{resetNotice}</p> : null}
          {notice ? <p className="auth-notice" role="status">{notice}</p> : null}
          {pendingCreation ? <p className="auth-create-notice" role="status">该邮箱尚未注册。确认邮箱无误后，点击「创建并登录」将使用当前邮箱和密码创建{qqEnabled ? "团团" : "本地"}账户，并自动登录。</p> : null}
          <div className="auth-fields">
            <div className={shakingField === "email" ? "auth-field is-shaking" : "auth-field"}>
              <div className="auth-field-with-icon">
                <Mail className="auth-field-icon" size={20} aria-hidden="true" />
                <AuthEmailInput
                  inputRef={emailInputRef}
                  registering={creating}
                  value={email}
                  disabled={busy}
                  error={fieldErrors.email}
                  onChange={handlePrimaryEmailChange}
                />
              </div>
              {emailCorrection ? (
                <p className="auth-email-typo">
                  是否想输入{" "}
                  <button type="button" disabled={busy} onClick={() => { handlePrimaryEmailChange(emailCorrection); emailInputRef.current?.focus(); }}>
                    {emailCorrection}
                  </button>
                  ？
                </p>
              ) : null}
              {fieldErrors.email ? <small id="auth-email-error" className="auth-field-error">{fieldErrors.email}</small> : null}
            </div>
            {emailOtp ? (config?.registration_open !== false ? <p className="auth-notice">{hostedMode ? "新邮箱验证后将自动创建账号并视作同意《隐私政策》。" : "新邮箱验证后将自动创建账号。"}</p> : null) : <div className={shakingField === "password" ? "auth-field is-shaking" : "auth-field"}>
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
                  onKeyDown={syncCapsLock}
                  onKeyUp={syncCapsLock}
                  onBlur={() => setCapsLockOn(false)}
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
              {capsLockOn ? (
                <small className="auth-caps-warning" aria-live="polite">
                  <AlertTriangle size={13} aria-hidden="true" />
                  已开启大写锁定
                </small>
              ) : null}
              {creating ? <PasswordGuidance password={password} email={email} id="auth-password-guidance" /> : null}
              {fieldErrors.password ? <small id="auth-password-error" className="auth-field-error" role="alert">{fieldErrors.password}</small> : null}
            </div>}
            {registering ? (
              <div className={shakingField === "passwordConfirmation" ? "auth-field is-shaking" : "auth-field"}>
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
                    onKeyDown={syncCapsLock}
                    onKeyUp={syncCapsLock}
                    onBlur={() => setCapsLockOn(false)}
                    onChange={(event) => {
                      setPasswordConfirmation(event.target.value);
                      if (fieldErrors.passwordConfirmation) setFieldErrors((current) => ({ ...current, passwordConfirmation: undefined }));
                    }}
                  />
                  <label className="auth-floating-label" htmlFor="auth-password-confirm">确认密码</label>
                  {confirmMatched ? (
                    <span className="auth-confirm-match" aria-label="两次输入的密码一致" title="两次输入的密码一致">
                      <Check size={15} aria-hidden="true" />
                    </span>
                  ) : null}
                </span>
                {fieldErrors.passwordConfirmation || confirmMismatch ? <small id="auth-password-confirm-error" className="auth-field-error">{fieldErrors.passwordConfirmation || "两次输入的密码不一致"}</small> : null}
              </div>
            ) : null}
            {config?.invite_only && creating ? (
              <div className={shakingField === "inviteCode" ? "auth-field is-shaking" : "auth-field"}>
                <span className="auth-field-with-icon">
                  <Ticket className="auth-field-icon" size={20} aria-hidden="true" />
                  <input
                    id="auth-invite-code"
                    type="text"
                    name="invite_code"
                    placeholder={creating ? "请输入邀请码" : "邀请码（新账号注册需填写）"}
                    value={inviteCode}
                    disabled={busy}
                    aria-invalid={Boolean(fieldErrors.inviteCode)}
                    aria-describedby={fieldErrors.inviteCode ? "auth-invite-code-error" : undefined}
                    onChange={(event) => {
                      setInviteCode(event.target.value);
                      setError("");
                      if (fieldErrors.inviteCode) setFieldErrors((current) => ({ ...current, inviteCode: undefined }));
                    }}
                  />
                  <label className="auth-floating-label" htmlFor="auth-invite-code">邀请码</label>
                </span>
                {fieldErrors.inviteCode ? <small id="auth-invite-code-error" className="auth-field-error" role="alert">{fieldErrors.inviteCode}</small> : null}
              </div>
            ) : null}
            {creating && !emailOtp && config?.turnstile_site_key ? (
              <TurnstileWidget siteKey={config.turnstile_site_key} resetNonce={turnstileResetNonce} onToken={setTurnstileToken} />
            ) : null}
            {creating && !emailOtp && hostedMode ? (
              <div className={shakingField === "policyAccepted" ? "auth-field is-shaking" : "auth-field"}>
                <label className="auth-policy-agree">
                  <input
                    type="checkbox"
                    checked={policyAccepted}
                    disabled={busy}
                    onChange={(event) => {
                      setPolicyAccepted(event.target.checked);
                      if (fieldErrors.policyAccepted) setFieldErrors((current) => ({ ...current, policyAccepted: undefined }));
                    }}
                  />
                  <span>我已阅读并同意 <a href={privacyPolicyHash}>《隐私政策》</a></span>
                </label>
                {fieldErrors.policyAccepted ? <small className="auth-field-error" role="alert">{fieldErrors.policyAccepted}</small> : null}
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
                {hostedMode ? "保持登录" : "记住我"}
              </label>
              <span className="auth-visually-hidden" id="auth-remember-description">在这台设备上保持登录状态并记住登录邮箱</span>
              {!emailOtp ? (config?.email_otp_available ? (
                <button type="button" className="auth-forgot-link" disabled={busy} onClick={() => openResetMode("email")}>
                  忘记密码？
                </button>
              ) : <details className="auth-password-help">
                <summary>忘记密码？</summary>
                <p>
                  {qqEnabled ? "已绑定 QQ 的账号可以通过 QQ 登录。" : "可联系管理员获取一次性重置口令。"}
                  {" "}
                  <button type="button" className="auth-forgot-inline-btn" onClick={() => openResetMode("token")}>
                    使用重置口令
                  </button>
                </p>
              </details>) : null}
            </div>
          ) : null}
          {error && !fieldErrors.password && emailOtpModalStep === "closed" ? (
            <p className="auth-error" role="alert">
              <span>{error}</span>
              {errorKind === "exists" ? <button type="button" className="auth-error-action" onClick={() => switchMode(false)}>去登录</button> : null}
              {errorKind === "network" ? <button type="button" className="auth-error-action" onClick={() => { setError(""); setErrorKind(""); setBootNonce((value) => value + 1); }}>重新连接</button> : null}
            </p>
          ) : null}
          {qqNotice ? <p className={qqNotice.error ? "auth-error" : "auth-notice"} role={qqNotice.error ? "alert" : "status"}>{qqNotice.message}</p> : null}
          <button className="auth-submit" type="submit" disabled={busy || qqBusy || cooldown > 0} aria-busy={submittingForm}>
            {submittingForm ? <Loader2 className="auth-submit-spinner" size={17} aria-hidden="true" /> : null}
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
      {emailOtpModalStep === "captcha" ? (
        <div
          className="auth-captcha-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="auth-captcha-title"
          aria-describedby="auth-captcha-description"
          onKeyDown={trapEmailOtpModalFocus}
        >
          <form className="auth-captcha-dialog" onSubmit={submitCaptchaModal} noValidate>
            <header className="auth-captcha-header">
              <span className="auth-captcha-badge"><ShieldCheck size={16} aria-hidden="true" /></span>
              <div>
                <h2 id="auth-captcha-title">请完成图形验证</h2>
                <p id="auth-captcha-description">输入下方 4 位图形字符后发送邮箱验证码</p>
              </div>
              <button
                type="button"
                className="auth-captcha-close"
                aria-label="关闭图形验证"
                disabled={busy}
                onClick={dismissCaptchaStep}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </header>
            <div className="auth-captcha-row">
              <button
                type="button"
                className="auth-captcha-image-btn"
                aria-label="刷新图形验证码"
                title="点击刷新图形验证码"
                disabled={busy || captchaLoading}
                onClick={() => void loadCaptcha(true)}
              >
                {captchaLoading ? (
                  <span className="auth-captcha-loading"><Loader2 className="auth-submit-spinner" size={16} aria-hidden="true" /></span>
                ) : captchaImage ? (
                  <img src={captchaImage} alt="图形验证码" />
                ) : (
                  <span className="auth-captcha-empty">加载失败</span>
                )}
              </button>
              <div className="auth-captcha-input-wrap">
                <input
                  id="auth-captcha-code"
                  ref={captchaInputRef}
                  className="auth-captcha-input"
                  type="text"
                  autoComplete="off"
                  autoCapitalize="characters"
                  maxLength={8}
                  placeholder="输入 4 位字符"
                  aria-label="图形验证码"
                  value={captchaCode}
                  disabled={busy}
                  aria-invalid={Boolean(captchaError)}
                  aria-describedby={captchaError ? "auth-captcha-error" : undefined}
                  onChange={(event) => {
                    setCaptchaCode(event.target.value.toUpperCase());
                    if (captchaError) setCaptchaError("");
                  }}
                />
                <button
                  type="button"
                  className="auth-captcha-refresh-link"
                  disabled={busy || captchaLoading}
                  onClick={() => void loadCaptcha(true)}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>看不清，换一张</span>
                </button>
              </div>
            </div>
            {captchaError ? <p id="auth-captcha-error" className="auth-error" role="alert"><span>{captchaError}</span></p> : null}
            <div className="auth-captcha-actions">
              <button type="button" className="auth-secondary-button" disabled={busy} onClick={dismissCaptchaStep}>
                取消
              </button>
              <button type="submit" className="auth-submit" disabled={busy || captchaLoading || !captchaId}>
                {busy && requestingEmailCode ? (
                  <>
                    <Loader2 className="auth-submit-spinner" size={16} aria-hidden="true" />
                    <span>验证并发送…</span>
                  </>
                ) : "确认发送"}
              </button>
            </div>
          </form>
        </div>
      ) : null}
      {emailOtpModalStep === "otp" ? (
        <div
          className="auth-captcha-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="auth-otp-modal-title"
          aria-describedby="auth-otp-modal-description"
          onKeyDown={trapEmailOtpModalFocus}
        >
          <form ref={otpModalFormRef} className="auth-captcha-dialog" onSubmit={(event) => void submit(event)} noValidate aria-busy={busy}>
            <header className="auth-captcha-header">
              <span className="auth-captcha-badge"><Mail size={16} aria-hidden="true" /></span>
              <div>
                <h2 id="auth-otp-modal-title">输入邮箱验证码</h2>
                <p id="auth-otp-modal-description">验证码已发送至 {email.trim().toLowerCase()}</p>
              </div>
              <button
                type="button"
                className="auth-captcha-close"
                aria-label="关闭邮箱验证码弹窗"
                disabled={busy}
                onClick={() => closeEmailOtpModal(true)}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </header>
            <div className={shakingField === "code" ? "auth-field is-shaking" : "auth-field"}>
              <span className="auth-field-with-icon auth-field-otp">
                <OtpCodeInput
                  id="auth-email-code"
                  inputRef={codeInputRef}
                  value={code}
                  disabled={busy}
                  invalid={Boolean(fieldErrors.code)}
                  describedBy={fieldErrors.code ? "auth-email-code-error" : undefined}
                  onChange={(nextCode) => {
                    window.clearTimeout(autoSubmitTimerRef.current);
                    setCode(nextCode);
                    setError("");
                    if (fieldErrors.code) setFieldErrors((current) => ({ ...current, code: undefined }));
                    const digits = nextCode.trim();
                    if (digits.length < 6) {
                      lastAutoSubmittedCodeRef.current = "";
                      return;
                    }
                    if (
                      /^\d{6}$/.test(digits) &&
                      !config?.invite_only &&
                      digits !== lastAutoSubmittedCodeRef.current &&
                      !busy && !qqBusy && !cooldown && !submitController.current
                    ) {
                      autoSubmitTimerRef.current = window.setTimeout(() => {
                        if (submitController.current || busy || qqBusy || cooldown) return;
                        lastAutoSubmittedCodeRef.current = digits;
                        otpModalFormRef.current?.requestSubmit();
                      }, 120);
                    }
                  }}
                />
                <label className="auth-visually-hidden" htmlFor="auth-email-code">邮箱验证码</label>
              </span>
              {fieldErrors.code ? <small id="auth-email-code-error" className="auth-field-error" role="alert">{fieldErrors.code}</small> : null}
            </div>
            {config?.invite_only ? (
              <div className={shakingField === "inviteCode" ? "auth-field is-shaking" : "auth-field"}>
                <span className="auth-field-with-icon">
                  <Ticket className="auth-field-icon" size={20} aria-hidden="true" />
                  <input
                    id="auth-invite-code"
                    type="text"
                    name="invite_code"
                    placeholder="邀请码（新账号注册需填写）"
                    value={inviteCode}
                    disabled={busy}
                    aria-invalid={Boolean(fieldErrors.inviteCode)}
                    aria-describedby={fieldErrors.inviteCode ? "auth-invite-code-error" : undefined}
                    onChange={(event) => {
                      setInviteCode(event.target.value);
                      setError("");
                      if (fieldErrors.inviteCode) setFieldErrors((current) => ({ ...current, inviteCode: undefined }));
                    }}
                  />
                  <label className="auth-floating-label" htmlFor="auth-invite-code">邀请码</label>
                </span>
                {fieldErrors.inviteCode ? <small id="auth-invite-code-error" className="auth-field-error" role="alert">{fieldErrors.inviteCode}</small> : null}
              </div>
            ) : null}
            <div className="auth-otp-modal-meta">
              <div className="auth-email-toast" role="status">
                {now < resendUntil - emailResendDelayMs + emailToastDurationMs ? <span>验证码发送成功</span> : null}
              </div>
              <span className="auth-mode-switch">
                <button
                  type="button"
                  disabled={busy || qqBusy || cooldown > 0 || resendSeconds > 0}
                  onClick={(event) => void submit(event, true)}
                >
                  {busy && requestingEmailCode ? "发送中…" : resendSeconds ? `${resendSeconds} 秒后可重发` : "重新发送验证码"}
                </button>
              </span>
            </div>
            {error ? <p className="auth-error" role="alert"><span>{error}</span></p> : null}
            <div className="auth-captcha-actions">
              <button type="button" className="auth-secondary-button" disabled={busy} onClick={() => closeEmailOtpModal(true)}>
                取消
              </button>
              <button type="submit" className="auth-submit" disabled={busy || qqBusy || cooldown > 0} aria-busy={busy && !requestingEmailCode}>
                {busy && !requestingEmailCode ? (
                  <>
                    <Loader2 className="auth-submit-spinner" size={16} aria-hidden="true" />
                    <span>正在登录…</span>
                  </>
                ) : cooldown ? `${cooldown} 秒后重试` : "登录"}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </AuthGateShell>
  );
}

function trapEmailOtpModalFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "Tab") return;
  const focusable = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    )
  ).filter((item) => item.tabIndex !== -1);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !event.currentTarget.contains(active)) {
      event.preventDefault();
      last.focus();
    }
    return;
  }
  if (active === last || !event.currentTarget.contains(active)) {
    event.preventDefault();
    first.focus();
  }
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
            <BrandWordmark />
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
