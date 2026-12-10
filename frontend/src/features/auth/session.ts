import { COOKIE_SESSION_MARKER, cookieSessionReference, isCookieSessionReference } from "../../api/sessionHeaders";
import { readStorageItem, removeStorageItem } from "../../storage";

export type AuthUser = {
  id?: number;
  email: string;
  display_name?: string;
  has_avatar?: boolean;
  qq_enabled?: boolean;
  qq_bound?: boolean;
  qq_only?: boolean;
  password_enabled?: boolean;
  email_verified?: boolean;
};
/** 已验证的会话及其到期时间（毫秒），旧版 Bearer 的到期时间可能不可解析。 */
export type AuthSession = { token: string; user: AuthUser; expiresAt: number | null };
/** 账号信息更新沿用当前会话，密码变更可传入新会话的固定到期时间。 */
export type UpdateSession = (token: string, user: AuthUser, expiresAt?: number) => void;
export const tokenStorageKey = "tuantuan-auth-token";

function readStorage(storage: "localStorage" | "sessionStorage") {
  return readStorageItem(tokenStorageKey, storage);
}

/** Read the token of this browser session; tokens persisted by older builds are purged, never restored. */
export function readStoredToken() {
  const token = readStorage("sessionStorage");
  removeStorageItem(tokenStorageKey, "localStorage");
  return token && !isCookieSessionReference(token) ? token : null;
}

export function writeStoredToken(token: string) {
  clearStoredToken();
  try {
    window.sessionStorage.setItem(tokenStorageKey, token);
  } catch {
    // Restricted storage still permits the current in-memory session.
  }
}

export function clearStoredToken() {
  for (const storage of ["localStorage", "sessionStorage"] as const) {
    removeStorageItem(tokenStorageKey, storage);
  }
}

/** 读取鉴权响应中的用户信息，缺少邮箱时抛出错误。 */
export function validateAuthUser(value: unknown): AuthUser {
  const user = (value as { user?: AuthUser } | null)?.user;
  if (typeof user?.email === "string" && user.email) return user;
  throw new Error("登录服务返回了无效数据，请重试");
}

/** 校验登录、恢复或密码变更返回的会话。响应格式不匹配时抛出错误。 */
export function validateSession(value: unknown, cookie: boolean): AuthSession {
  const user = validateAuthUser(value);
  const session = value as { access_token?: unknown; session_id?: unknown; expires_at?: unknown };
  if (cookie) {
    const { session_id: id, expires_at: expiresAt } = session;
    if (typeof id === "string" && id.trim() && id !== COOKIE_SESSION_MARKER
      && typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && expiresAt > 0) {
      return { token: cookieSessionReference(id), user, expiresAt: expiresAt * 1000 };
    }
  } else if (typeof session.access_token === "string" && session.access_token && !isCookieSessionReference(session.access_token)) {
    return { token: session.access_token, user, expiresAt: tokenExpiresAt(session.access_token) };
  }
  throw new Error("登录服务返回了无效数据，请重试");
}

export function tokenExpiresAt(token: string): number | null {
  try {
    const encoded = token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=")));
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch { return null; }
}
