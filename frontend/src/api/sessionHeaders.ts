export const SESSION_HEADER = "X-Tuantuan-Session";
export const COOKIE_SESSION_MARKER = "cookie";
const COOKIE_SESSION_PREFIX = "cookie:";

/** 判断此 API 是否与当前浏览器页面同源并支持 Cookie 会话。 */
export function supportsCookieSession(apiBase: string): boolean {
  if (window.__TAURI__) return false;
  try {
    return new URL(apiBase || "/", window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

/** 将服务端会话标识转换为仅在内存中使用的请求引用。 */
export function cookieSessionReference(sessionId: string): string {
  return `${COOKIE_SESSION_PREFIX}${sessionId}`;
}

/** 判断请求引用是否来自 Cookie 会话。 */
export function isCookieSessionReference(reference: string): boolean {
  return reference.startsWith(COOKIE_SESSION_PREFIX);
}

/** 为已验证的会话生成请求头，供 JSON、事件流和文件请求复用。 */
export function sessionHeaders(apiBase: string, reference?: string): Record<string, string> {
  if (!reference) return {};
  if (!isCookieSessionReference(reference)) return { Authorization: `Bearer ${reference}` };
  return supportsCookieSession(apiBase) ? { [SESSION_HEADER]: reference.slice(COOKIE_SESSION_PREFIX.length) } : {};
}

/** 从已发送的鉴权头还原请求的会话引用，用于忽略旧会话的失效响应。 */
export function requestSessionReference(headers: Headers): string | undefined {
  const authorization = headers.get("Authorization");
  if (authorization?.startsWith("Bearer ")) return authorization.slice(7);
  const sessionId = headers.get(SESSION_HEADER);
  if (sessionId && sessionId !== COOKIE_SESSION_MARKER) return cookieSessionReference(sessionId);
  return undefined;
}
