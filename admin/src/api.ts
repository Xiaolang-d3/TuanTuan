const BASE = import.meta.env.DEV ? "/api" : "";
const SESSION_HEADER = "X-Tuantuan-Session";
let sessionId: string | undefined;
let currentAdmin: AdminMe | null = null;

class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function sameOriginUrl(path: string): URL {
  const url = new URL(path, window.location.origin);
  if (url.origin !== window.location.origin) throw new Error("管理接口必须同源");
  return url;
}

async function send<T>(path: string, init: RequestInit, marker?: string): Promise<T> {
  const url = sameOriginUrl(path);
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

/** 同源下载导出文件（如 CSV），自动携带当前会话标识。 */
export async function downloadFile(path: string, filename: string): Promise<void> {
  const url = sameOriginUrl(path);
  const headers = new Headers();
  if (sessionId) headers.set(SESSION_HEADER, sessionId);
  const response = await fetch(`${url.origin}${BASE}${url.pathname}${url.search}`, {
    headers, credentials: "same-origin", mode: "same-origin", redirect: "error"
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new ApiError(response.status, typeof body.detail === "string" ? body.detail : `导出失败 (${response.status})`);
  }
  const blob = await response.blob();
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(href);
}

/** 返回当前已验证会话对应的管理员信息。 */
export function getCurrentAdmin(): AdminMe | null {
  return currentAdmin;
}

async function verifyAdmin(id: string) {
  const admin = await send<AdminMe>("/admin/me", {}, id);
  sessionId = id;
  currentAdmin = admin;
}

/** 清理旧版存储，通过 Cookie 恢复并验证管理员身份；无有效会话时返回 false。 */
export async function restoreSession(): Promise<boolean> {
  localStorage.removeItem("tuantuan-admin-token");
  sessionId = undefined;
  currentAdmin = null;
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
  currentAdmin = null;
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
  currentAdmin = null;
}

export type AdminMe = { id?: number; email?: string; role?: "admin" | "user" };
export type Connection = { id: string; name: string; model_base_url: string; model_protocol: string; enabled: boolean; revision: number; api_key_configured: boolean };
export type Profile = {
  id: string;
  connection_id: string;
  model_name: string;
  name: string;
  enabled: boolean;
  revision: number;
  supported_purposes: string[];
  output_types?: string[];
  context_limit?: number | null;
  reasoning_effort?: string | null;
  parameters?: { temperature?: number; max_output_tokens?: number };
  price_per_million_input?: number | null;
  price_per_million_output?: number | null;
  capabilities?: Record<string, string>;
};
/** 平台媒体模型单价：图片按张，视频按秒。 */
export type MediaPrice = { profile_id: string; kind: "image" | "video"; unit_price_usd: number };
export type Catalog = { connections: Connection[]; profiles: Profile[]; default_profile_id: string | null; purpose_defaults: Record<string, string | null>; purpose_version: number };
export type ModelHealth = {
  calls: number;
  errors: number;
  success_rate: number | null;
  avg_latency_ms: number | null;
  last_error_at?: string | null;
  error_breakdown: { code: string; label: string; count: number }[];
};
export type ModelHealthMap = Record<string, ModelHealth>;
export type ModelTestResult = { ok: boolean; profile_id: string; model_name: string; latency_ms: number; error_code: string; message: string };
export type AdminUser = {
  id: number;
  email: string;
  display_name: string;
  role: "admin" | "user";
  status: "active" | "disabled";
  created_at: string;
  last_active_at: number | null;
  active_sessions: number;
  login_methods: ("password" | "email_otp" | "qq")[];
  locked: boolean;
};
export type AdminUserPage = { items: AdminUser[]; total: number; page: number; page_size: number };
export type AdminSession = { id: string; current: boolean; created_at: number; last_used_at: number; expires_at: number; user_agent: string; ip_hint: string; persistent: boolean };
export type AdminUserDetail = AdminUser & {
  sessions: AdminSession[];
  usage: {
    start_date: string;
    end_date: string;
    today: {
      calls: number; tokens: number; images: number; videos: number;
      call_limit: number | null; token_limit: number | null; image_limit: number | null; video_limit: number | null;
    };
    rows: { model_name: string; calls: number; errors: number; input_tokens: number; output_tokens: number; cost_usd: number | null }[];
  };
  storage: WorkspaceStorage | null;
};
export type UsageRow = { user_id: number; email: string; profile_id: string; model_name: string; calls: number; errors: number; input_tokens: number; output_tokens: number; cost_usd: number | null };
export type DailyUsagePoint = { day: string; calls: number; errors: number; input_tokens: number; output_tokens: number; cost_usd: number };
export type UsageReport = {
  start_date: string;
  end_date: string;
  summary: { calls: number; errors: number; success_rate: number | null; input_tokens: number; output_tokens: number; cost_usd: number | null; avg_latency_ms: number | null };
  daily: DailyUsagePoint[];
  rows: UsageRow[];
};
export type AdminInviteCode = {
  code_hash: string;
  code_preview: string;
  note: string;
  max_uses: number;
  used_count: number;
  expires_at: number | null;
  created_at?: string;
  revoked_at: number | null;
  code?: string;
};
export type PlatformPolicy = {
  registration_open: boolean;
  registration_invite_only: boolean;
  allow_platform_models_for_users: boolean;
  global_daily_call_limit: number | null;
  global_daily_token_limit: number | null;
  global_daily_cost_limit_usd: number | null;
  user_daily_call_limit: number | null;
  user_daily_token_limit: number | null;
  global_daily_image_limit: number | null;
  global_daily_video_limit: number | null;
  user_daily_image_limit: number | null;
  user_daily_video_limit: number | null;
  announcement_enabled: boolean;
  announcement_title: string;
  announcement_body: string;
  announcement_level: "info" | "warning" | "danger";
  alert_enabled: boolean;
  alert_error_rate_threshold: number;
  alert_min_calls: number;
  alert_window_minutes: number;
  alert_cooldown_minutes: number;
  alert_channel: "webhook" | "qq_group";
  alert_webhook_configured: boolean;
  alert_webhook_url_preview: string;
  alert_qq_app_id: string;
  alert_qq_group_openid: string;
  alert_qq_secret_configured: boolean;
};
export type AlertEvent = { id: number; channel: string; status: string; error_rate: number; calls: number; errors: number; message: string; created_at: string };
export type WorkspaceStorage = { user_id: number; email: string; total_bytes: number; db_bytes: number; attachments_bytes: number; other_bytes: number };
export type StorageStats = {
  total_bytes: number;
  auth_db_bytes: number;
  platform_db_bytes: number;
  avatars_bytes: number;
  workspaces_total_bytes: number;
  workspaces: WorkspaceStorage[];
};
export type CleanupResult = { deleted_model_events: number; deleted_auth_records: number; skipped_locked_dbs?: number; freed_bytes: number; after_bytes: number };
export type SystemInfo = {
  version: string;
  instance_id: string;
  database: { status: string; reason?: string; schema_version?: number; required_schema_version?: number; database_path?: string };
};
export type Overview = {
  service: SystemInfo;
  users: { total: number; active: number; disabled: number; admins: number; new_7d: number; active_sessions: number };
  models: {
    connections_total: number;
    connections_enabled: number;
    profiles_total: number;
    profiles_published: number;
    purpose_defaults: { purpose: string; profile_id: string | null; model_name: string | null; connection_name: string | null; health: ModelHealth | null }[];
  };
  usage_7d: { calls: number; errors: number; success_rate: number | null; input_tokens: number; output_tokens: number; cost_usd: number | null };
};
export type AuditLogItem = { id: number; actor_user_id: number; actor_email: string; action: string; target_type: string; target_id: string; summary: string; created_at: string };
export type AuditLogPage = { items: AuditLogItem[]; total: number; limit: number; offset: number };
