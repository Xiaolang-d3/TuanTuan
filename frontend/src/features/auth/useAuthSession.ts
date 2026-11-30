import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, createApiClient, SESSION_EXPIRED_EVENT } from "../../api/client";
import { COOKIE_SESSION_MARKER, isCookieSessionReference, SESSION_HEADER, supportsCookieSession } from "../../api/sessionHeaders";
import {
  AuthSession, AuthUser, clearStoredToken, readStoredToken,
  tokenExpiresAt, tokenStorageKey, UpdateSession, validateSession, writeStoredToken
} from "./session";

type VerifiedSession = AuthSession & { apiBase: string };

/** 管理页面的会话验证、固定到期时间和退出状态。 */
export function useAuthSession(apiBase: string, checkCookie: boolean) {
  const [token, setToken] = useState(readStoredToken);
  const [verified, setVerified] = useState<VerifiedSession | null>(null);
  const [checkedCookieApiBase, setCheckedCookieApiBase] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState("");
  const [restoreNonce, setRestoreNonce] = useState(0);
  const [notice, setNotice] = useState("");
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const logoutPending = useRef(false);
  const tokenRef = useRef(token);
  const authenticated = verified?.token === token && verified.apiBase === apiBase ? verified : null;
  const bearerToken = token && !isCookieSessionReference(token) ? token : undefined;
  // 优先验证旧标签页的 Bearer；公共页面首次打开时延后探测 Cookie。
  const probeCookie = !bearerToken && checkCookie && checkedCookieApiBase !== apiBase && supportsCookieSession(apiBase);
  const restoring = !authenticated && Boolean(bearerToken || probeCookie);

  const reset = useCallback((message = "") => {
    clearStoredToken();
    tokenRef.current = null;
    setToken(null);
    setVerified(null);
    setRestoreError("");
    setRestoreNonce(0);
    setLogoutError("");
    setNotice(message);
  }, []);

  useEffect(() => {
    if (!restoring) return;
    const controller = new AbortController();
    let timer: number | undefined;
    void createApiClient(apiBase, bearerToken)<{ user: AuthUser }>("/auth/me", {
      signal: controller.signal,
      ...(probeCookie && { headers: { [SESSION_HEADER]: COOKIE_SESSION_MARKER }, cache: "no-store" })
    }).then((payload) => {
      if (controller.signal.aborted || tokenRef.current !== token) return;
      const session = validateSession(probeCookie ? payload : { ...payload, access_token: bearerToken }, probeCookie);
      if (probeCookie) {
        tokenRef.current = session.token;
        setToken(session.token);
        setCheckedCookieApiBase(apiBase);
        setNotice("");
      }
      setVerified({ ...session, apiBase });
      setRestoreError("");
      setRestoreNonce(0);
    }).catch((reason: unknown) => {
      if (controller.signal.aborted || tokenRef.current !== token) return;
      if (reason instanceof ApiError && reason.status === 401) {
        if (probeCookie) {
          setCheckedCookieApiBase(apiBase);
          setRestoreError("");
          setRestoreNonce(0);
        } else {
          reset("登录状态已失效，请重新登录");
        }
        return;
      }
      setRestoreError("登录服务暂时不可用，请重新连接。正在自动重试…");
      timer = window.setTimeout(() => setRestoreNonce((value) => value + 1), Math.min(30_000, 1500 * 2 ** Math.min(restoreNonce, 5)));
    });
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [apiBase, token, bearerToken, probeCookie, restoring, restoreNonce, reset]);

  useEffect(() => {
    const onExpired = (event: Event) => {
      const expired = (event as CustomEvent<{ token?: string }>).detail?.token;
      if (expired && expired === tokenRef.current && !logoutPending.current) {
        reset("登录状态已失效，请重新登录");
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== tokenStorageKey && event.key !== null) return;
      const current = tokenRef.current;
      if (current && isCookieSessionReference(current)) return;
      const next = readStoredToken();
      if (next === current) return;
      tokenRef.current = next;
      setToken(next);
      setVerified(null);
      setRestoreError("");
      setRestoreNonce(0);
      setNotice(next ? "" : "账户已在其他窗口退出，请重新登录");
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
      window.removeEventListener("storage", onStorage);
    };
  }, [reset]);

  const expiresAt = authenticated?.expiresAt;
  useEffect(() => {
    if (expiresAt == null || !token) return;
    const expire = () => { if (tokenRef.current === token) reset("登录已到期，请重新登录"); };
    const timer = window.setTimeout(expire, Math.max(0, expiresAt - Date.now()));
    const onFocus = () => { if (Date.now() >= expiresAt) expire(); };
    window.addEventListener("focus", onFocus);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", onFocus); };
  }, [expiresAt, token, reset]);

  function acceptSession(session: AuthSession) {
    if (isCookieSessionReference(session.token)) {
      clearStoredToken();
      setCheckedCookieApiBase(apiBase);
    } else {
      writeStoredToken(session.token);
    }
    tokenRef.current = session.token;
    setToken(session.token);
    setVerified({ ...session, apiBase });
    setRestoreError("");
    setRestoreNonce(0);
    setNotice("");
    setLogoutError("");
  }

  const updateSession: UpdateSession = (nextToken, user, nextExpiry) => {
    if (!authenticated || tokenRef.current !== authenticated.token) return;
    if (nextToken === authenticated.token) {
      setVerified({ ...authenticated, user });
      return;
    }
    acceptSession({ token: nextToken, user, expiresAt: nextExpiry ?? tokenExpiresAt(nextToken) });
  };

  async function logout() {
    if (logoutPending.current || !authenticated) return;
    logoutPending.current = true;
    const outgoing = authenticated.token;
    setLogoutBusy(true);
    setLogoutError("");
    try {
      await createApiClient(apiBase, outgoing)("/auth/logout", { method: "POST" });
      if (tokenRef.current === outgoing) reset();
    } catch (reason) {
      if (tokenRef.current !== outgoing) return;
      if (reason instanceof ApiError && reason.status === 401) reset();
      else setLogoutError("退出未完成，请重新连接后重试。");
    } finally { logoutPending.current = false; setLogoutBusy(false); }
  }

  return {
    authenticated, restoring, restoreError, notice, logoutBusy, logoutError,
    acceptSession, updateSession, logout,
    retryRestore: () => { setRestoreError(""); setRestoreNonce((value) => value + 1); }
  };
}
