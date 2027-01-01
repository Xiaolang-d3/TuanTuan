import { Camera, Check, Eye, EyeOff, LoaderCircle, LogOut, Save, Trash2, X } from "lucide-react";
import { FormEvent, useEffect, useRef, useState } from "react";
import { createApiClient } from "../../api/client";
import { isCookieSessionReference } from "../../api/sessionHeaders";
import { type AuthUser, type UpdateSession, validateSession } from "../auth/session";
import { ActionButton } from "../../components/ui/ActionButton";
import { OtpCodeInput } from "../../components/OtpCodeInput";
import { PasswordGuidance } from "../../components/PasswordGuidance";
import { newPasswordError, passwordLength, passwordMaxLength, passwordMinLength } from "../auth/passwordPolicy";
import { beginQq, canUseQq } from "../auth/qq";
import { presetAvatarFile } from "./avatar-raster";
import { avatarPresets, type AvatarPreset } from "./avatar-presets";
import { PresetAvatarPicker } from "./PresetAvatarPicker";
import { EmailOtpSettings, type EmailOtpStatus } from "./EmailOtpSettings";
import { ConfirmAction, type PendingAction } from "./ConfirmAction";
import "./account-settings.css";

type ActiveSessionItem = {
  id: string;
  current: boolean;
  created_at: number;
  last_used_at: number;
  expires_at: number;
  user_agent: string;
  ip_hint: string;
  persistent: boolean;
};

function formatSessionTimestamp(unixSeconds: number): string {
  if (!unixSeconds) return "未知";
  return new Date(unixSeconds * 1000).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type Props = {
  apiBase: string;
  accessToken: string;
  account: AuthUser;
  avatarUrl: string | null;
  onAccountChange: (account: AuthUser) => void;
  onPasswordChanged: UpdateSession;
};

const nameLimit = 40;
const avatarMaxBytes = 2 * 1024 * 1024;
const avatarTypes = new Set(["image/png", "image/jpeg", "image/webp"]);

function validateAvatar(file: File) {
  const typed = avatarTypes.has(file.type);
  const named = /\.(png|jpe?g|webp)$/i.test(file.name);
  if (!typed && !named) return "请选择 PNG、JPEG 或 WebP 图片";
  if (file.size > avatarMaxBytes) return "图片不能超过 2MB";
  return "";
}

export function AccountSettingsPage({
  apiBase,
  accessToken,
  account,
  avatarUrl,
  onAccountChange,
  onPasswordChanged
}: Props) {
  const fetchJson = createApiClient(apiBase, accessToken);
  const fileRef = useRef<HTMLInputElement>(null);
  const localAvatarRef = useRef<string | null>(null);
  const [displayName, setDisplayName] = useState(account.display_name || "");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [visibleFields, setVisibleFields] = useState({ current: false, next: false, confirm: false });
  const [profileBusy, setProfileBusy] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [profileNotice, setProfileNotice] = useState("");
  const [avatarNotice, setAvatarNotice] = useState("");
  const [passwordNotice, setPasswordNotice] = useState("");
  const [profileError, setProfileError] = useState("");
  const [avatarError, setAvatarError] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [currentPasswordError, setCurrentPasswordError] = useState("");
  const [localAvatar, setLocalAvatar] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [qqBusy, setQqBusy] = useState(false);
  const [confirmUnbindQq, setConfirmUnbindQq] = useState(false);
  const [qqError, setQqError] = useState("");
  // Which built-in avatar was applied during this visit. The account only stores
  // the resulting picture, so after a reload there is no preset to highlight.
  const [presetActiveId, setPresetActiveId] = useState<string | null>(null);
  const [presetBusyId, setPresetBusyId] = useState<string | null>(null);
  const [presetStatus, setPresetStatus] = useState<{ tone: "notice" | "error"; text: string } | null>(null);
  const [emailOtpStatus, setEmailOtpStatus] = useState<EmailOtpStatus | null>(null);
  const [emailBindStep, setEmailBindStep] = useState<"idle" | "input" | "code">("idle");
  const [bindEmail, setBindEmail] = useState("");
  const [bindEmailPassword, setBindEmailPassword] = useState("");
  const [bindEmailCode, setBindEmailCode] = useState("");
  const [bindEmailBusy, setBindEmailBusy] = useState(false);
  const [bindEmailError, setBindEmailError] = useState("");
  const [bindEmailNotice, setBindEmailNotice] = useState("");
  const [initialPassword, setInitialPassword] = useState("");
  const [initialPasswordConfirm, setInitialPasswordConfirm] = useState("");
  const [initialPasswordVisible, setInitialPasswordVisible] = useState(false);
  const [initialPasswordBusy, setInitialPasswordBusy] = useState(false);
  const [initialPasswordError, setInitialPasswordError] = useState("");
  const [initialPasswordNotice, setInitialPasswordNotice] = useState("");
  const [needsSecurityVerify, setNeedsSecurityVerify] = useState(false);
  const [securityVerifyTarget, setSecurityVerifyTarget] = useState<"password" | "email" | null>(null);
  const [securityCode, setSecurityCode] = useState("");
  const [securityCodeSent, setSecurityCodeSent] = useState(false);
  const [securityBusy, setSecurityBusy] = useState(false);
  const [sessions, setSessions] = useState<ActiveSessionItem[] | null>(null);
  const [sessionsBusy, setSessionsBusy] = useState(false);
  const [sessionsError, setSessionsError] = useState("");
  const [sessionsNotice, setSessionsNotice] = useState("");
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);

  useEffect(() => {
    setDisplayName(account.display_name || "");
  }, [account.display_name]);

  function replaceLocalAvatar(url: string | null) {
    if (localAvatarRef.current && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(localAvatarRef.current);
    }
    localAvatarRef.current = url;
    setLocalAvatar(url);
  }

  useEffect(() => {
    if (!avatarUrl || !localAvatarRef.current) return;
    replaceLocalAvatar(null);
  }, [avatarUrl]);

  useEffect(() => () => {
    if (localAvatarRef.current && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(localAvatarRef.current);
    }
  }, []);

  useEffect(() => {
    if (!profileNotice && !avatarNotice && !passwordNotice) return;
    const timer = window.setTimeout(() => {
      setProfileNotice("");
      setAvatarNotice("");
      setPasswordNotice("");
    }, 3200);
    return () => window.clearTimeout(timer);
  }, [profileNotice, avatarNotice, passwordNotice]);

  const savedName = (account.display_name || "").trim();
  const dirty = displayName.trim() !== savedName;
  const nameCount = displayName.trim().length;
  const preview = localAvatar || avatarUrl;
  const initial = (displayName.trim() || (account.qq_only ? "QQ" : account.email)).slice(0, 1).toUpperCase();
  const qqAvailable = account.qq_enabled && canUseQq(apiBase);
  const passwordReady = Boolean(
    currentPassword
    && !newPasswordError(newPassword, account.email)
    && newPassword.normalize("NFC") !== currentPassword.normalize("NFC")
    && confirmPassword
    && newPassword.normalize("NFC") === confirmPassword.normalize("NFC")
  );
  const confirmMismatch = Boolean(confirmPassword && newPassword.normalize("NFC") !== confirmPassword.normalize("NFC"));
  // A photo upload and a preset pick write the same avatar, so they serialize.
  const avatarLocked = avatarBusy || presetBusyId !== null;

  async function saveProfile(event?: FormEvent) {
    event?.preventDefault();
    if (profileBusy || !dirty) return;
    setProfileBusy(true);
    setProfileError("");
    setProfileNotice("");
    try {
      const payload = await fetchJson<{ user: AuthUser }>("/auth/me", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ display_name: displayName })
      });
      onAccountChange(payload.user);
      setProfileNotice(payload.user.display_name ? "昵称已保存" : account.qq_only ? "已恢复默认昵称" : "已恢复为使用邮箱显示");
    } catch (reason) {
      setProfileError(reason instanceof Error ? reason.message : "保存失败");
    } finally {
      setProfileBusy(false);
    }
  }

  function revertName() {
    setDisplayName(account.display_name || "");
    setProfileError("");
    setProfileNotice("");
  }

  async function uploadAvatar(file: File) {
    const invalid = validateAvatar(file);
    if (invalid) {
      setAvatarError(invalid);
      setAvatarNotice("");
      if (fileRef.current) fileRef.current.value = "";
      return;
    }
    replaceLocalAvatar(typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : null);
    setAvatarBusy(true);
    setAvatarError("");
    setAvatarNotice("");
    setPresetStatus(null);
    try {
      const body = new FormData();
      body.append("file", file);
      const payload = await fetchJson<{ user: AuthUser }>("/auth/me/avatar", { method: "POST", body });
      onAccountChange(payload.user);
      setPresetActiveId(null);
      setAvatarNotice("头像已更新");
    } catch (reason) {
      replaceLocalAvatar(null);
      setAvatarError(reason instanceof Error ? reason.message : "头像上传失败");
    } finally {
      setAvatarBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function applyPreset(preset: AvatarPreset) {
    if (avatarBusy || presetBusyId) return;
    setPresetBusyId(preset.id);
    setPresetStatus(null);
    setAvatarError("");
    try {
      // The built-in artwork is an SVG, so it is rasterised locally and then
      // sent through the very same upload endpoint a photo would use.
      const file = await presetAvatarFile(preset);
      const body = new FormData();
      body.append("file", file);
      const payload = await fetchJson<{ user: AuthUser }>("/auth/me/avatar", { method: "POST", body });
      onAccountChange(payload.user);
      setPresetActiveId(preset.id);
      setPresetStatus({ tone: "notice", text: `已换成${preset.label}` });
    } catch (reason) {
      setPresetStatus({ tone: "error", text: reason instanceof Error ? reason.message : "头像更新失败" });
    } finally {
      setPresetBusyId(null);
    }
  }

  async function removeAvatar() {
    setAvatarBusy(true);
    setAvatarError("");
    setAvatarNotice("");
    setPresetStatus(null);
    try {
      const payload = await fetchJson<{ user: AuthUser }>("/auth/me/avatar", { method: "DELETE" });
      replaceLocalAvatar(null);
      onAccountChange(payload.user);
      setPresetActiveId(null);
      setAvatarNotice("已移除头像");
    } catch (reason) {
      setAvatarError(reason instanceof Error ? reason.message : "头像删除失败");
    } finally {
      setAvatarBusy(false);
    }
  }

  async function savePassword(event: FormEvent) {
    event.preventDefault();
    if (passwordBusy) return;
    if (confirmMismatch) {
      setPasswordError("两次输入的新密码不一致");
      return;
    }
    const policyError = newPasswordError(newPassword, account.email);
    if (policyError) {
      setPasswordError(policyError);
      return;
    }
    if (newPassword.normalize("NFC") === currentPassword.normalize("NFC")) {
      setPasswordError("新密码不能与当前密码相同");
      return;
    }
    setPasswordBusy(true);
    setPasswordError("");
    setCurrentPasswordError("");
    setPasswordNotice("");
    try {
      const payload = await fetchJson("/auth/me/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_password: currentPassword, new_password: newPassword })
      });
      const cookie = isCookieSessionReference(accessToken);
      const next = validateSession(payload, cookie);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setVisibleFields({ current: false, next: false, confirm: false });
      setPasswordOpen(false);
      if (cookie && next.expiresAt !== null) onPasswordChanged(next.token, next.user, next.expiresAt);
      else onPasswordChanged(next.token, next.user);
      setPasswordNotice("密码已更新，当前登录仍然有效");
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "修改密码失败";
      if (message.includes("当前密码")) setCurrentPasswordError(message);
      else setPasswordError(message);
    } finally {
      setPasswordBusy(false);
    }
  }

  /** 收起修改密码表单并丢弃已输入的密码，避免明文留在内存里。 */
  function closePasswordForm() {
    setPasswordOpen(false);
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setVisibleFields({ current: false, next: false, confirm: false });
    setPasswordError("");
    setCurrentPasswordError("");
  }

  function toggleVisible(field: keyof typeof visibleFields) {
    setVisibleFields((current) => ({ ...current, [field]: !current[field] }));
  }

  async function bindQq() {
    if (qqBusy) return;
    setQqBusy(true);
    setQqError("");
    try {
      await beginQq(apiBase, accessToken);
    } catch (reason) {
      setQqError(reason instanceof Error ? reason.message : "无法打开 QQ 授权，请重试。");
      setQqBusy(false);
    }
  }

  async function unbindQq() {
    if (qqBusy) return;
    setQqBusy(true);
    setQqError("");
    try {
      const payload = await fetchJson<{ user: AuthUser }>("/auth/qq/bind", { method: "DELETE" });
      setConfirmUnbindQq(false);
      onAccountChange(payload.user);
    } catch (reason) {
      setQqError(reason instanceof Error ? reason.message : "解绑 QQ 失败，请重试。");
    } finally {
      setQqBusy(false);
    }
  }

  async function sendSecurityVerifyCode() {
    if (securityBusy) return;
    setSecurityBusy(true);
    if (securityVerifyTarget === "password") setInitialPasswordError("");
    if (securityVerifyTarget === "email") setBindEmailError("");
    try {
      await fetchJson<{ ok: true }>("/auth/me/security-code/request", { method: "POST" });
      setSecurityCodeSent(true);
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : "发送安全验证码失败";
      if (securityVerifyTarget === "password") setInitialPasswordError(msg);
      else setBindEmailError(msg);
    } finally {
      setSecurityBusy(false);
    }
  }

  async function submitSetPassword(event: FormEvent) {
    event.preventDefault();
    if (initialPasswordBusy) return;
    if (initialPassword.normalize("NFC") !== initialPasswordConfirm.normalize("NFC")) {
      setInitialPasswordError("两次输入的新密码不一致");
      return;
    }
    const policyErr = newPasswordError(initialPassword, account.email);
    if (policyErr) {
      setInitialPasswordError(policyErr);
      return;
    }
    if (needsSecurityVerify && securityVerifyTarget === "password" && !/^\d{6}$/.test(securityCode.trim())) {
      setInitialPasswordError("请输入 6 位当前邮箱安全验证码");
      return;
    }
    setInitialPasswordBusy(true);
    setInitialPasswordError("");
    setInitialPasswordNotice("");
    try {
      const payload = await fetchJson("/auth/me/password/set", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          new_password: initialPassword,
          ...(needsSecurityVerify && securityVerifyTarget === "password" ? { verification_code: securityCode.trim() } : {}),
        }),
      });
      const cookie = isCookieSessionReference(accessToken);
      const next = validateSession(payload, cookie);
      setInitialPassword("");
      setInitialPasswordConfirm("");
      setNeedsSecurityVerify(false);
      setSecurityVerifyTarget(null);
      setSecurityCode("");
      setSecurityCodeSent(false);
      if (cookie && next.expiresAt !== null) onPasswordChanged(next.token, next.user, next.expiresAt);
      else onPasswordChanged(next.token, next.user);
      setInitialPasswordNotice("登录密码已设置");
    } catch (reason) {
      if (reason instanceof Error && reason.message.includes("验证当前邮箱")) {
        setNeedsSecurityVerify(true);
        setSecurityVerifyTarget("password");
      }
      setInitialPasswordError(reason instanceof Error ? reason.message : "设置密码失败");
    } finally {
      setInitialPasswordBusy(false);
    }
  }

  async function submitEmailBind(event: FormEvent) {
    event.preventDefault();
    if (bindEmailBusy) return;
    const cleanEmail = bindEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setBindEmailError("请输入有效的邮箱地址");
      return;
    }
    const needsCurrentPassword = !account.qq_only && account.password_enabled !== false;
    if (emailBindStep === "input") {
      if (needsCurrentPassword && !bindEmailPassword) {
        setBindEmailError("请输入当前密码");
        return;
      }
      if (needsSecurityVerify && securityVerifyTarget === "email" && !/^\d{6}$/.test(securityCode.trim())) {
        setBindEmailError("请输入 6 位当前邮箱安全验证码");
        return;
      }
      setBindEmailBusy(true);
      setBindEmailError("");
      setBindEmailNotice("");
      try {
        await fetchJson<{ ok: true }>("/auth/me/email/request", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: cleanEmail,
            ...(needsCurrentPassword ? { current_password: bindEmailPassword } : {}),
            ...(needsSecurityVerify && securityVerifyTarget === "email" ? { verification_code: securityCode.trim() } : {}),
          }),
        });
        setNeedsSecurityVerify(false);
        setSecurityVerifyTarget(null);
        setSecurityCode("");
        setSecurityCodeSent(false);
        setEmailBindStep("code");
      } catch (reason) {
        if (reason instanceof Error && reason.message.includes("验证当前邮箱")) {
          setNeedsSecurityVerify(true);
          setSecurityVerifyTarget("email");
        }
        setBindEmailError(reason instanceof Error ? reason.message : "发送验证码失败");
      } finally {
        setBindEmailBusy(false);
      }
      return;
    }
    if (!/^\d{6}$/.test(bindEmailCode.trim())) {
      setBindEmailError("请输入 6 位数字验证码");
      return;
    }
    setBindEmailBusy(true);
    setBindEmailError("");
    try {
      const payload = await fetchJson("/auth/me/email/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: cleanEmail, code: bindEmailCode.trim() }),
      });
      const cookie = isCookieSessionReference(accessToken);
      const next = validateSession(payload, cookie);
      setEmailBindStep("idle");
      setBindEmail("");
      setBindEmailPassword("");
      setBindEmailCode("");
      if (cookie && next.expiresAt !== null) onPasswordChanged(next.token, next.user, next.expiresAt);
      else onPasswordChanged(next.token, next.user);
      setBindEmailNotice(account.qq_only ? "登录邮箱已绑定" : "登录邮箱已更换");
    } catch (reason) {
      setBindEmailError(reason instanceof Error ? reason.message : "验证码无效或已过期");
    } finally {
      setBindEmailBusy(false);
    }
  }

  async function loadSessions() {
    if (sessionsBusy) return;
    setSessionsBusy(true);
    setSessionsError("");
    setSessionsNotice("");
    try {
      const res = await fetchJson<{ items: ActiveSessionItem[] }>("/auth/me/sessions", { cache: "no-store" });
      setSessions(res.items);
    } catch (reason) {
      setSessionsError(reason instanceof Error ? reason.message : "加载活跃设备失败");
    } finally {
      setSessionsBusy(false);
    }
  }

  async function revokeSingleSession(sessionId: string) {
    setSessionsBusy(true);
    setSessionsError("");
    setSessionsNotice("");
    try {
      await fetchJson<{ ok: true }>(`/auth/me/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
      setSessions((prev) => prev ? prev.filter((item) => item.id !== sessionId) : prev);
      setSessionsNotice("已下线该设备会话");
    } catch (reason) {
      setSessionsError(reason instanceof Error ? reason.message : "下线设备失败");
    } finally {
      setSessionsBusy(false);
    }
  }

  async function revokeOtherDevices() {
    setSessionsBusy(true);
    setSessionsError("");
    setSessionsNotice("");
    try {
      const res = await fetchJson<{ revoked: number }>("/auth/me/sessions/revoke-others", { method: "POST" });
      setSessions((prev) => prev ? prev.filter((item) => item.current) : prev);
      setSessionsNotice(`已下线 ${res.revoked} 台其他设备`);
    } catch (reason) {
      setSessionsError(reason instanceof Error ? reason.message : "操作失败");
    } finally {
      setSessionsBusy(false);
    }
  }

  const canUnbindQq = Boolean(
    account.qq_bound
    && !account.qq_only
    && (account.password_enabled !== false || account.email_verified || emailOtpStatus?.enabled),
  );
  const canBindOrChangeEmail = Boolean(account.qq_only || emailOtpStatus?.available);

  return (
    <section className="account-settings-page">
      <p className="account-storage-note">昵称和头像保存在{account.qq_enabled || account.qq_bound ? "团团" : "本机"}账户中，与资料库内容分开。</p>

      <form className="settings-group" aria-labelledby="account-profile-title" onSubmit={(event) => void saveProfile(event)}>
        <header className="settings-group-header">
          <div>
            <h2 id="account-profile-title">账号信息</h2>
            <p>点头像即可更换。改完昵称后保存，侧栏会马上更新。</p>
          </div>
        </header>
        <div className="settings-group-panel account-panel">
        <div className="account-identity">
          <div
            className={`account-avatar-block ${dragOver ? "is-drop" : ""} ${avatarBusy ? "is-busy" : ""}`}
            onDragEnter={(event) => { event.preventDefault(); setDragOver(true); }}
            onDragOver={(event) => { event.preventDefault(); setDragOver(true); }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragOver(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragOver(false);
              const file = event.dataTransfer.files[0];
              if (file) void uploadAvatar(file);
            }}
          >
            <button
              className="account-avatar"
              type="button"
              disabled={avatarLocked}
              onClick={() => fileRef.current?.click()}
              aria-label={account.has_avatar || preview ? "更换头像" : "上传头像"}
            >
              {preview ? <img src={preview} alt="" /> : <span className="account-avatar-glyph">{initial}</span>}
              <span className="account-avatar-overlay" aria-hidden="true">
                {avatarBusy ? <LoaderCircle className="spinning" size={18} /> : <Camera size={18} />}
                <em>{avatarBusy ? "处理中" : preview ? "更换" : "上传"}</em>
              </span>
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              disabled={avatarLocked}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void uploadAvatar(file);
              }}
            />
            <div className="account-avatar-actions">
              <button type="button" onClick={() => fileRef.current?.click()} disabled={avatarLocked}>
                <Camera size={15} />{preview ? "更换头像" : "上传头像"}
              </button>
              {account.has_avatar || localAvatar ? (
                <button type="button" onClick={() => void removeAvatar()} disabled={avatarLocked}>
                  <Trash2 size={15} />移除
                </button>
              ) : null}
            </div>
            <small>拖入或点击头像，支持 PNG / JPEG / WebP，最大 2MB。</small>
            {avatarError ? <p className="account-field-error" role="alert">{avatarError}</p> : null}
            {avatarNotice ? <p className="account-notice"><Check size={14} />{avatarNotice}</p> : null}
          </div>
          <div className="account-fields">
            <label htmlFor="account-display-name">
              <span>昵称</span>
              <span className="account-name-input">
                <input
                  id="account-display-name"
                  value={displayName}
                  maxLength={nameLimit}
                  placeholder="怎么称呼你"
                  autoComplete="nickname"
                  aria-label="昵称"
                  aria-invalid={Boolean(profileError)}
                  aria-describedby="account-display-name-count"
                  onChange={(event) => {
                    setDisplayName(event.target.value);
                    setProfileNotice("");
                    setProfileError("");
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && dirty) {
                      event.preventDefault();
                      revertName();
                    }
                  }}
                />
                <small id="account-display-name-count" className={nameCount >= nameLimit ? "is-limit" : undefined}>
                  {nameCount}/{nameLimit}
                </small>
              </span>
            </label>
            {!account.qq_only ? <div className="account-email-row">
              <p className="account-email-line">
                <span>登录邮箱</span>
                <strong>{account.email}</strong>
              </p>
              {canBindOrChangeEmail && emailBindStep === "idle" ? (
                <button
                  type="button"
                  className="account-text-action"
                  onClick={() => { setEmailBindStep("input"); setBindEmail(""); setBindEmailPassword(""); setBindEmailCode(""); setBindEmailError(""); setBindEmailNotice(""); }}
                >
                  更换邮箱
                </button>
              ) : null}
            </div> : (
              <div className="account-email-row">
                <p className="account-email-line"><span>登录邮箱</span><strong>未绑定</strong></p>
                {emailBindStep === "idle" ? (
                  <button
                    type="button"
                    className="account-text-action"
                    onClick={() => { setEmailBindStep("input"); setBindEmail(""); setBindEmailPassword(""); setBindEmailCode(""); setBindEmailError(""); setBindEmailNotice(""); }}
                  >
                    绑定邮箱
                  </button>
                ) : null}
              </div>
            )}
            {bindEmailNotice ? <p className="account-notice"><Check size={14} />{bindEmailNotice}</p> : null}
            {profileError ? <p className="account-field-error" role="alert">{profileError}</p> : null}
            {profileNotice ? <p className="account-notice"><Check size={14} />{profileNotice}</p> : null}
            {dirty ? (
              <div className="account-inline-actions">
                <ActionButton variant="secondary" type="button" onClick={revertName} disabled={profileBusy}>
                  <X size={15} />取消
                </ActionButton>
                <ActionButton variant="primary" type="submit" disabled={profileBusy}>
                  {profileBusy ? <LoaderCircle className="spinning" size={16} /> : <Save size={16} />}
                  {profileBusy ? "保存中…" : "保存昵称"}
                </ActionButton>
              </div>
            ) : null}
          </div>
        </div>
        <section className="account-preset-block" aria-labelledby="account-preset-title">
          <header className="account-preset-heading">
            <div>
              <h4 id="account-preset-title">奶龙头像</h4>
              <small>挑一个直接换上，也可以继续用自己的照片。</small>
            </div>
            <button type="button" className="setting-button" aria-expanded={presetsOpen} aria-controls="account-preset-list" onClick={() => setPresetsOpen(open => !open)}>
              {presetsOpen ? "收起" : "选择预设头像"}
            </button>
          </header>
          <div id="account-preset-list" hidden={!presetsOpen}>
            {presetsOpen ? <PresetAvatarPicker
              presets={avatarPresets}
              activeId={presetActiveId}
              busyId={presetBusyId}
              disabled={avatarLocked}
              onSelect={(preset) => void applyPreset(preset)}
            /> : null}
          </div>
          {presetStatus ? (presetStatus.tone === "error"
            ? <p className="account-preset-status account-preset-error" role="alert">{presetStatus.text}</p>
            : <p className="account-preset-status" role="status"><Check size={14} aria-hidden="true" />{presetStatus.text}</p>) : null}
        </section>
        </div>
      </form>

      {emailBindStep !== "idle" ? (
        <form className="settings-group" aria-labelledby="account-bind-email-title" onSubmit={(event) => void submitEmailBind(event)}>
          <header className="settings-group-header">
            <div>
              <h2 id="account-bind-email-title">{account.qq_only ? "绑定登录邮箱" : "更换登录邮箱"}</h2>
              <p>{emailBindStep === "code" ? `验证码已发送至 ${bindEmail.trim().toLowerCase()}` : "验证新邮箱后，即可用该邮箱接收验证码或找回密码。"}</p>
            </div>
          </header>
          <div className="settings-group-panel account-panel">
          <div className="account-fields">
            {emailBindStep === "input" ? (
              <>
                <label htmlFor="account-new-email">
                  <span>新邮箱地址</span>
                  <input
                    id="account-new-email"
                    type="email"
                    placeholder="name@example.com"
                    value={bindEmail}
                    disabled={bindEmailBusy}
                    onChange={(event) => { setBindEmail(event.target.value); setBindEmailError(""); }}
                  />
                </label>
                {!account.qq_only && account.password_enabled !== false ? (
                  <label htmlFor="account-bind-email-password">
                    <span>当前密码</span>
                    <input
                      id="account-bind-email-password"
                      type="password"
                      autoComplete="current-password"
                      placeholder="验证当前账号密码"
                      value={bindEmailPassword}
                      disabled={bindEmailBusy}
                      onChange={(event) => { setBindEmailPassword(event.target.value); setBindEmailError(""); }}
                    />
                  </label>
                ) : null}
                {needsSecurityVerify && securityVerifyTarget === "email" ? (
                  <div className="account-otp-field">
                    <label htmlFor="account-bind-security-code">
                      <span>当前邮箱安全验证码</span>
                    </label>
                    <OtpCodeInput
                      id="account-bind-security-code"
                      value={securityCode}
                      disabled={bindEmailBusy || securityBusy}
                      onChange={(next) => { setSecurityCode(next); setBindEmailError(""); }}
                    />
                    <div className="account-inline-actions">
                      <ActionButton variant="secondary" type="button" disabled={securityBusy || bindEmailBusy} onClick={() => void sendSecurityVerifyCode()}>
                        {securityBusy ? "发送中…" : securityCodeSent ? "重发安全验证码" : "发送安全验证码"}
                      </ActionButton>
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              <div className="account-otp-field">
                <label htmlFor="account-bind-email-code">
                  <span>邮箱验证码</span>
                </label>
                <OtpCodeInput
                  id="account-bind-email-code"
                  value={bindEmailCode}
                  disabled={bindEmailBusy}
                  invalid={Boolean(bindEmailError)}
                  onChange={(next) => { setBindEmailCode(next); setBindEmailError(""); }}
                />
              </div>
            )}
            {bindEmailError ? <p className="account-field-error" role="alert">{bindEmailError}</p> : null}
            <div className="account-inline-actions">
              <ActionButton variant="secondary" type="button" disabled={bindEmailBusy} onClick={() => { setEmailBindStep("idle"); setBindEmailError(""); }}>取消</ActionButton>
              <ActionButton variant="primary" type="submit" disabled={bindEmailBusy}>
                {emailBindStep === "input" ? (bindEmailBusy ? "发送中…" : "发送验证码") : (bindEmailBusy ? "确认中…" : "确认绑定")}
              </ActionButton>
            </div>
          </div>
          </div>
        </form>
      ) : null}

      {qqAvailable || account.qq_bound ? <section className="settings-group" aria-labelledby="account-qq-title">
        <header className="settings-group-header">
          <div>
            <h2 id="account-qq-title">QQ 登录</h2>
            <p>{account.qq_only ? "此账户使用 QQ 登录。" : account.password_enabled === false ? "绑定后也可用 QQ 登录当前账户。" : "绑定后可用 QQ 登录当前账户，邮箱密码仍然可用。"}</p>
          </div>
        </header>
        <div className="settings-group-panel account-panel">
        {qqError ? <p className="account-field-error" role="alert">{qqError}</p> : null}
        <footer className="account-card-footer">
          <span>{!qqAvailable && !account.qq_bound ? "QQ 登录暂不可用" : account.qq_bound ? "已绑定 QQ" : "尚未绑定"}</span>
          {qqAvailable && !account.qq_bound ? <ActionButton variant="secondary" type="button" disabled={qqBusy} onClick={() => void bindQq()}>
            {qqBusy ? "正在前往 QQ…" : "绑定 QQ"}
          </ActionButton> : null}
          {canUnbindQq ? (
            confirmUnbindQq ? (
              <div className="account-inline-actions">
                <ActionButton variant="secondary" type="button" disabled={qqBusy} onClick={() => setConfirmUnbindQq(false)}>取消</ActionButton>
                <ActionButton variant="primary" type="button" disabled={qqBusy} onClick={() => void unbindQq()}>
                  {qqBusy ? "解绑中…" : "确认解绑"}
                </ActionButton>
              </div>
            ) : (
              <ActionButton variant="secondary" type="button" disabled={qqBusy} onClick={() => setConfirmUnbindQq(true)}>
                解绑 QQ
              </ActionButton>
            )
          ) : null}
        </footer>
        </div>
      </section> : null}

      {!account.qq_only ? <EmailOtpSettings key={`${apiBase}:${account.id}:${account.email}:${accessToken}`} apiBase={apiBase} accessToken={accessToken} email={account.email} onStatusChange={setEmailOtpStatus} /> : null}

      {!account.qq_only && account.password_enabled === false ? (
        <form className="settings-group" aria-labelledby="account-set-password-title" onSubmit={(event) => void submitSetPassword(event)} noValidate>
          <header className="settings-group-header">
            <div>
              <h2 id="account-set-password-title">设置登录密码</h2>
              <p>设置后，除了验证码外也可以使用邮箱和密码登录。</p>
            </div>
          </header>
          <div className="settings-group-panel account-panel">
          <div className="account-password-fields">
            <label htmlFor="account-init-new-password">
              <span id="account-init-new-password-label">新密码</span>
              <span className="account-password-input">
                <input
                  id="account-init-new-password"
                  aria-labelledby="account-init-new-password-label"
                  type={initialPasswordVisible ? "text" : "password"}
                  autoComplete="new-password"
                  placeholder="设置登录密码"
                  disabled={initialPasswordBusy}
                  value={initialPassword}
                  onChange={(event) => { setInitialPassword(event.target.value); setInitialPasswordError(""); setInitialPasswordNotice(""); }}
                />
                <button type="button" onClick={() => setInitialPasswordVisible((v) => !v)} aria-label={initialPasswordVisible ? "隐藏密码" : "显示密码"}>
                  {initialPasswordVisible ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </span>
              <PasswordGuidance password={initialPassword} email={account.email} id="account-init-password-guidance" />
            </label>
            <label htmlFor="account-init-confirm-password">
              <span>确认新密码</span>
              <input
                id="account-init-confirm-password"
                type={initialPasswordVisible ? "text" : "password"}
                autoComplete="new-password"
                placeholder="再次输入新密码"
                disabled={initialPasswordBusy}
                value={initialPasswordConfirm}
                onChange={(event) => { setInitialPasswordConfirm(event.target.value); setInitialPasswordError(""); setInitialPasswordNotice(""); }}
              />
            </label>
            {needsSecurityVerify && securityVerifyTarget === "password" ? (
              <div className="account-otp-field">
                <label htmlFor="account-init-security-code">
                  <span>当前邮箱安全验证码</span>
                </label>
                <OtpCodeInput
                  id="account-init-security-code"
                  value={securityCode}
                  disabled={initialPasswordBusy || securityBusy}
                  onChange={(next) => { setSecurityCode(next); setInitialPasswordError(""); }}
                />
                <div className="account-inline-actions">
                  <ActionButton variant="secondary" type="button" disabled={securityBusy || initialPasswordBusy} onClick={() => void sendSecurityVerifyCode()}>
                    {securityBusy ? "发送中…" : securityCodeSent ? "重发安全验证码" : "发送安全验证码"}
                  </ActionButton>
                </div>
              </div>
            ) : null}
          </div>
          {initialPasswordError ? <p className="account-field-error" role="alert">{initialPasswordError}</p> : null}
          {initialPasswordNotice ? <p className="account-notice"><Check size={14} />{initialPasswordNotice}</p> : null}
          <footer className="account-card-footer">
            <span>至少 {passwordMinLength} 个字符</span>
            <ActionButton variant="primary" type="submit" disabled={initialPasswordBusy || !initialPassword || !initialPasswordConfirm}>
              {initialPasswordBusy ? <LoaderCircle className="spinning" size={16} /> : <Save size={16} />}
              {initialPasswordBusy ? "设置中…" : "设置密码"}
            </ActionButton>
          </footer>
          </div>
        </form>
      ) : null}

      {!account.qq_only && account.password_enabled !== false ? <form className="settings-group" aria-labelledby="account-password-title" onSubmit={(event) => void savePassword(event)} noValidate>
        <header className="settings-group-header">
          <div>
            <h2 id="account-password-title">修改密码</h2>
            <p>更新后其他登录会话失效，当前标签页继续使用。</p>
          </div>
        </header>
        <div className="settings-group-panel account-panel">
        {passwordOpen ? <>
        <div className="account-password-fields">
          <label htmlFor="account-current-password">
            <span id="account-current-password-label">当前密码</span>
            <span className="account-password-input">
              <input
                id="account-current-password"
                aria-labelledby="account-current-password-label"
                type={visibleFields.current ? "text" : "password"}
                autoComplete="current-password"
                disabled={passwordBusy}
                value={currentPassword}
                aria-invalid={Boolean(currentPasswordError)}
                onChange={(event) => {
                  setCurrentPassword(event.target.value);
                  setCurrentPasswordError("");
                  setPasswordError("");
                  setPasswordNotice("");
                }}
              />
              <button type="button" onClick={() => toggleVisible("current")} aria-label={visibleFields.current ? "隐藏当前密码" : "显示当前密码"}>
                {visibleFields.current ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </span>
            {currentPasswordError ? <small className="account-field-error" role="alert">{currentPasswordError}</small> : null}
          </label>
          <label htmlFor="account-new-password">
            <span id="account-new-password-label">新密码</span>
            <span className="account-password-input">
              <input
                id="account-new-password"
                aria-labelledby="account-new-password-label"
                type={visibleFields.next ? "text" : "password"}
                autoComplete="new-password"
                placeholder="设置新密码"
                disabled={passwordBusy}
                value={newPassword}
                aria-invalid={Boolean(newPassword && newPasswordError(newPassword, account.email))}
                aria-describedby="account-password-guidance"
                onChange={(event) => {
                  setNewPassword(event.target.value);
                  setPasswordError("");
                  setPasswordNotice("");
                }}
              />
              <button type="button" onClick={() => toggleVisible("next")} aria-label={visibleFields.next ? "隐藏新密码" : "显示新密码"}>
                {visibleFields.next ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </span>
            <PasswordGuidance password={newPassword} email={account.email} id="account-password-guidance" />
          </label>
          <label htmlFor="account-confirm-password">
            <span id="account-confirm-password-label">确认新密码</span>
            <span className="account-password-input">
              <input
                id="account-confirm-password"
                aria-labelledby="account-confirm-password-label"
                type={visibleFields.confirm ? "text" : "password"}
                autoComplete="new-password"
                disabled={passwordBusy}
                value={confirmPassword}
                aria-invalid={confirmMismatch}
                onChange={(event) => {
                  setConfirmPassword(event.target.value);
                  setPasswordError("");
                  setPasswordNotice("");
                }}
              />
              <button type="button" onClick={() => toggleVisible("confirm")} aria-label={visibleFields.confirm ? "隐藏确认密码" : "显示确认密码"}>
                {visibleFields.confirm ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </span>
            {confirmMismatch ? <small className="account-field-error" role="alert">两次输入的新密码不一致</small> : null}
          </label>
        </div>
        <ul className="account-password-hints" aria-live="polite">
          <li className={passwordLength(newPassword) >= passwordMinLength && passwordLength(newPassword) <= passwordMaxLength ? "ok" : undefined}>至少 {passwordMinLength} 个字符</li>
          <li className={newPassword && newPassword.normalize("NFC") !== currentPassword.normalize("NFC") ? "ok" : undefined}>与当前密码不同</li>
          <li className={confirmPassword && !confirmMismatch ? "ok" : undefined}>两次输入一致</li>
        </ul>
        {passwordError ? <p className="account-field-error" role="alert">{passwordError}</p> : null}
        {passwordNotice ? <p className="account-notice"><Check size={14} />{passwordNotice}</p> : null}
        <footer className="account-card-footer">
          <span>{passwordReady ? "可以更新密码" : "填完三项后即可更新"}</span>
          <div className="account-inline-actions">
            <ActionButton variant="secondary" type="button" disabled={passwordBusy} onClick={closePasswordForm}>取消</ActionButton>
            <ActionButton variant="primary" type="submit" disabled={passwordBusy || !passwordReady}>
              {passwordBusy ? <LoaderCircle className="spinning" size={16} /> : <Save size={16} />}
              {passwordBusy ? "更新中…" : "更新密码"}
            </ActionButton>
          </div>
        </footer>
        </> : <>
          {passwordNotice ? <p className="account-notice"><Check size={14} />{passwordNotice}</p> : null}
          <div className="account-collapsed-row">
            <span>密码已设置</span>
            <ActionButton variant="secondary" type="button" onClick={() => { setPasswordNotice(""); setPasswordOpen(true); }}>修改密码</ActionButton>
          </div>
        </>}
        </div>
      </form> : null}

      <section className="settings-group" aria-labelledby="account-sessions-title">
        <header className="settings-group-header">
          <div>
            <h2 id="account-sessions-title">活跃设备与会话</h2>
            <p>查看当前已登录的设备，支持单独下线或一键踢出其他设备。</p>
          </div>
        </header>
        <div className="settings-group-panel account-panel">
        {sessionsError ? <p className="account-field-error" role="alert">{sessionsError}</p> : null}
        {sessionsNotice ? <p className="account-notice"><Check size={14} />{sessionsNotice}</p> : null}
        {sessions ? (
          <div className="account-sessions-list">
            {sessions.length === 0 ? <p className="account-sessions-empty">暂无活跃会话记录</p> : sessions.map((item) => (
              <div key={item.id} className="account-session-row">
                <div className="account-session-meta">
                  <strong>
                    {item.user_agent || "浏览器 / 客户端"}
                    {item.current ? <span className="account-session-badge">当前设备</span> : null}
                    {item.persistent ? <span className="account-session-badge is-persistent">保持登录</span> : null}
                  </strong>
                  <small>
                    {item.ip_hint ? `${item.ip_hint} · ` : ""}最近活跃 {formatSessionTimestamp(item.last_used_at || item.created_at)} · 到期 {formatSessionTimestamp(item.expires_at)}
                  </small>
                </div>
                {!item.current ? (
                  <ActionButton variant="secondary" type="button" disabled={sessionsBusy} onClick={() => setPending({ title: "下线这台设备？", description: `${item.user_agent || "浏览器 / 客户端"} 需要重新登录才能继续使用。`, confirmLabel: "确认下线", run: () => void revokeSingleSession(item.id) })}>
                    <LogOut size={14} />下线
                  </ActionButton>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
        <footer className="account-card-footer">
          <span>{sessions ? `共 ${sessions.length} 个活跃会话` : "点击查看当前账号的所有在线会话"}</span>
          <div className="account-inline-actions">
            {sessions && sessions.some((item) => !item.current) ? (
              <ActionButton variant="secondary" type="button" disabled={sessionsBusy} onClick={() => setPending({ title: "下线其他设备？", description: "除当前设备外，其他已登录的设备都需要重新登录。", confirmLabel: "全部下线", run: () => void revokeOtherDevices() })}>
                下线其他设备
              </ActionButton>
            ) : null}
            <ActionButton variant="secondary" type="button" disabled={sessionsBusy} onClick={() => void loadSessions()}>
              {sessionsBusy ? "加载中…" : sessions ? "刷新列表" : "查看活跃设备"}
            </ActionButton>
          </div>
        </footer>
        </div>
      </section>
      <ConfirmAction action={pending} onClose={() => setPending(null)} />
    </section>
  );
}
