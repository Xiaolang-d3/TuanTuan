import { createApiClient } from "../../api/client";
import { COOKIE_SESSION_MARKER, SESSION_HEADER, supportsCookieSession } from "../../api/sessionHeaders";

export { supportsCookieSession as canUseQq } from "../../api/sessionHeaders";

export async function beginQq(apiBase: string, accessToken?: string) {
  const path = accessToken ? "/auth/qq/bind/start" : "/auth/qq/start";
  const { authorization_url } = await createApiClient(apiBase, accessToken)<{ authorization_url: string }>(path, { method: "POST" });
  const url = new URL(authorization_url);
  if (url.origin !== "https://graph.qq.com" || url.pathname !== "/oauth2.0/authorize" || url.username || url.password) {
    throw new Error("QQ 授权地址无效，请重试");
  }
  window.location.assign(url.href);
}

/** 完成 QQ 授权或确认创建、绑定账号。 */
export function finishQq(
  apiBase: string,
  accessToken?: string,
  decision?: { action: "create" | "bind"; confirmation: string; invite_code?: string; turnstile_token?: string },
  signal?: AbortSignal,
) {
  const headers = new Headers();
  if (!accessToken && supportsCookieSession(apiBase)) headers.set(SESSION_HEADER, COOKIE_SESSION_MARKER);
  if (decision) headers.set("Content-Type", "application/json");
  return createApiClient(apiBase, accessToken)("/auth/qq/finish", {
    method: "POST",
    signal,
    headers,
    body: decision && JSON.stringify(decision)
  });
}

export function readQqReturn() {
  return new URLSearchParams(window.location.search).get("qq_auth");
}

export function clearQqReturn() {
  const url = new URL(window.location.href);
  url.searchParams.delete("qq_auth");
  window.history.replaceState(window.history.state, "", url);
}
