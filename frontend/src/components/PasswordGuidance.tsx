import { newPasswordError, passwordHint, passwordLength, passwordMinLength } from "../features/auth/passwordPolicy";
import "./password-guidance.css";

function measurePasswordStrength(password: string, email: string): { level: 0 | 1 | 2 | 3; label: string; tone: "empty" | "weak" | "medium" | "strong" } {
  if (!password) return { level: 0, label: "", tone: "empty" };
  if (newPasswordError(password, email)) return { level: 1, label: "弱", tone: "weak" };
  const length = passwordLength(password);
  const categories = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((pattern) => pattern.test(password)).length;
  if ((length >= 12 && categories >= 3) || (length >= 16 && categories >= 2)) {
    return { level: 3, label: "强", tone: "strong" };
  }
  return { level: 2, label: "中", tone: "medium" };
}

export function PasswordGuidance({ password, email, id }: { password: string; email: string; id: string }) {
  const error = password ? newPasswordError(password, email) : undefined;
  const missing = passwordMinLength - passwordLength(password);
  const strength = measurePasswordStrength(password, email);
  return (
    <span className="password-guidance" id={id}>
      {password ? (
        <span className="password-strength-row" data-strength={strength.tone}>
          <span className="password-strength-meter" aria-hidden="true">
            {[1, 2, 3].map((step) => (
              <span key={step} className={strength.level >= step ? "password-strength-bar is-active" : "password-strength-bar"} />
            ))}
          </span>
          <span className="password-strength-label">强度：{strength.label}</span>
        </span>
      ) : null}
      <span className="password-guidance-hint">{passwordHint}</span>
      <span className="password-guidance-status" role="status" data-status={password ? error ? "invalid" : "valid" : "empty"}>
        {password ? error ? missing > 0 ? `还需 ${missing} 个字符` : error : "符合密码要求" : ""}
      </span>
    </span>
  );
}
