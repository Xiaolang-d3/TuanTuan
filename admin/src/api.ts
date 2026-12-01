const BASE = import.meta.env.DEV ? "/api" : "";
const SESSION_HEADER = "X-Tuantuan-Session";
let sessionId: string | undefined;

class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function send<T>(path: string, init: RequestInit, marker?: string): Promise<T> {
  const url = new URL(path, window.location.origin);
  if (url.origin !== window.location.origin) throw new Error("管理接口必须同源");
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  headers.delete("Authorization");
  headers.delete(SESSION_HEADER);
  if (marker) headers.set(SESSION_HEADER, marker);
  const response = await fetch(`${url.origin}${BASE}${url.pathname}${url.search}`, {
    ...init, headers, credentials: "same-origin", mode: "same-origin", redirect: "error"
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new ApiError(response.status, typeof body.detail === "string" ? body.detail : `请求失败 (${response.status})`);
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

/** 携带当前内存中的会话标识请求同源管理接口，失败时抛出后端错误。 */
export function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  return send<T>(path, init, sessionId);
}

async function verifyAdmin(id: string) {
  await send("/admin/me", {}, id);
  sessionId = id;
}

/** 清理旧版存储，通过 Cookie 恢复并验证管理员身份；无有效会话时返回 false。 */
export async function restoreSession(): Promise<boolean> {
  localStorage.removeItem("tuantuan-admin-token");
  sessionId = undefined;
  try {
    const { session_id } = await send<{ session_id: string }>("/auth/me", {}, "cookie");
    await verifyAdmin(session_id);
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return false;
    throw error;
  }
}

/** 使用邮箱和密码登录，验证管理权限，失败时撤销刚签发的会话。 */
export async function login(email: string, password: string) {
  sessionId = undefined;
  const { session_id } = await send<{ session_id: string }>("/auth/login", {
    method: "POST", body: JSON.stringify({ email, password })
  }, "cookie");
  try {
    await verifyAdmin(session_id);
  } catch (error) {
    await send("/auth/logout", { method: "POST" }, session_id);
    throw error;
  }
}

/** 撤销服务端会话并清除本地引用；网络失败时保留引用供重试。 */
export async function logout() {
  try {
    await request("/auth/logout", { method: "POST" });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) throw error;
  }
  sessionId = undefined;
}

export type Connection = { id: string; name: string; model_base_url: string; model_protocol: string; enabled: boolean; revision: number; api_key_configured: boolean };
export type Profile = { id: string; connection_id: string; model_name: string; name: string; enabled: boolean; revision: number; supported_purposes: string[]; output_types?: string[] };
export type Catalog = { connections: Connection[]; profiles: Profile[]; default_profile_id: string | null; purpose_defaults: Record<string, string | null>; purpose_version: number };
export type AdminUser = { id: number; email: string; display_name: string; role: "admin" | "user"; created_at: string };
export type UsageRow = { user_id: number; email: string; profile_id: string; model_name: string; calls: number; errors: number; input_tokens: number; output_tokens: number; cost_usd: number | null };
