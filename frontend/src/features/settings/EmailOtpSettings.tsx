import { Mail } from "lucide-react";
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createApiClient } from "../../api/client";
import { OtpCodeInput } from "../../components/OtpCodeInput";
import { ActionButton } from "../../components/ui";

export type EmailOtpStatus = { available: boolean; enabled: boolean };

/** 查询当前账号的邮箱验证码设置，并通过当前密码和验证码开通。 */
export function EmailOtpSettings({
  apiBase,
  accessToken,
  email,
  onStatusChange,
}: {
  apiBase: string;
  accessToken: string;
  email: string;
  onStatusChange?: (status: EmailOtpStatus | null) => void;
}) {
  const [status, setStatus] = useState<EmailOtpStatus | null>(null);
  const [step, setStep] = useState<"idle" | "password" | "code">("idle");
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const enableButtonRef = useRef<HTMLButtonElement>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const submission = useRef<AbortController | null>(null);
  const submitted = useRef(false);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  const confirming = step === "code";

  useEffect(() => {
    const controller = new AbortController();
    void createApiClient(apiBase, accessToken)<EmailOtpStatus>("/auth/email-otp/status", { signal: controller.signal, cache: "no-store" })
      .then((current) => {
        if (!controller.signal.aborted) {
          setStatus(current);
          onStatusChangeRef.current?.(current);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setStatus(null);
          onStatusChangeRef.current?.(null);
        }
      });
    return () => {
      controller.abort();
      submission.current?.abort();
    };
  }, [apiBase, accessToken]);

  useLayoutEffect(() => {
    if (busy || !submitted.current) return;
    if (step !== "idle") inputRef.current?.focus();
    if (step === "idle" && status?.enabled) statusRef.current?.focus();
    if (step === "idle" && !status?.enabled) enableButtonRef.current?.focus();
  }, [busy, status?.enabled, step]);

  function goTo(next: typeof step) {
    submitted.current = true;
    setStep(next);
    setValue("");
    setError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submission.current || step === "idle" || !value) return;
    if (confirming && !/^\d{6}$/.test(value.trim())) {
      setError("请输入 6 位数字验证码");
      inputRef.current?.focus();
      return;
    }
    const controller = new AbortController();
    submission.current = controller;
    setBusy(true);
    setError("");
    try {
      const fetchJson = createApiClient(apiBase, accessToken);
      const result = await fetchJson<{ enabled?: true }>(confirming ? "/auth/email-otp/enable/confirm" : "/auth/email-otp/enable/request", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(confirming ? { code: value.trim() } : { current_password: value })
      });
      if (controller.signal.aborted) return;
      if (confirming && result.enabled) {
        const nextStatus = { available: true, enabled: true };
        setStatus(nextStatus);
        onStatusChangeRef.current?.(nextStatus);
        goTo("idle");
        return;
      }
      if (!confirming) goTo("code");
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "操作失败，请重试。");
    } finally {
      submission.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (status?.available !== true) return null;
  return (
    <form className="account-card" aria-labelledby="account-email-otp-title" aria-busy={busy} onSubmit={(event) => void submit(event)}>
      <header className="library-foundation-heading">
        <span><Mail size={18} aria-hidden="true" /></span>
        <div>
          <h3 id="account-email-otp-title">邮箱验证码登录</h3>
          <p>开通后，可使用登录邮箱接收验证码并登录。</p>
        </div>
      </header>
      {step !== "idle" ? <div className="account-fields">
        {confirming ? <p className="account-email-line" role="status">
          <span>验证码已发送至</span>
          <strong>{email}</strong>
        </p> : null}
        <div className="account-otp-field">
          <label htmlFor="account-email-otp-input">
            <span>{confirming ? "邮箱验证码" : "开通所需的当前密码"}</span>
          </label>
          {confirming ? (
            <OtpCodeInput
              key="code"
              id="account-email-otp-input"
              inputRef={inputRef}
              value={value}
              disabled={busy}
              invalid={Boolean(error)}
              describedBy={error ? "account-email-otp-error" : undefined}
              onChange={(nextValue) => { setValue(nextValue); setError(""); }}
            />
          ) : (
            <input
              key={step}
              id="account-email-otp-input"
              ref={inputRef}
              type="password"
              name="current-password"
              autoComplete="current-password"
              value={value}
              disabled={busy}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "account-email-otp-error" : undefined}
              onChange={(event) => { setValue(event.target.value); setError(""); }}
            />
          )}
        </div>
        {error ? <p className="account-field-error" id="account-email-otp-error" role="alert">{error}</p> : null}
        <div className="account-inline-actions">
          {confirming ? <ActionButton variant="secondary" type="button" disabled={busy} onClick={() => goTo("password")}>重新获取验证码</ActionButton> : null}
          <ActionButton variant="secondary" type="button" disabled={busy} onClick={() => goTo("idle")}>取消</ActionButton>
          <ActionButton variant="primary" type="submit" disabled={busy || !value}>
            {confirming ? busy ? "正在确认…" : "确认开通" : busy ? "正在发送…" : "发送验证码"}
          </ActionButton>
        </div>
      </div> : <footer className="account-card-footer">
        <span ref={statusRef} tabIndex={-1} role="status">{status.enabled ? "已开通" : "尚未开通"}</span>
        {!status.enabled ? <ActionButton ref={enableButtonRef} variant="secondary" type="button" onClick={() => goTo("password")}>开通邮箱验证码登录</ActionButton> : null}
      </footer>}
    </form>
  );
}
