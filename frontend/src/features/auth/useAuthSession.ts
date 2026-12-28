import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, createApiClient, SESSION_EXPIRED_EVENT, SESSION_PERSISTENT_EVENT } from "../../api/client";
import { COOKIE_SESSION_MARKER, isCookieSessionReference, SESSION_HEADER, supportsCookieSession } from "../../api/sessionHeaders";
import {
  AuthSession, AuthUser, clearStoredToken, readStoredToken,
  tokenExpiresAt, tokenStorageKey, UpdateSession, validateSession, writeStoredToken
} from "./session";

type VerifiedSession = AuthSession & { apiBase: string };
const MAX_TIMEOUT_MS = 2_147_000_000;
const AUTH_SYNC_CHANNEL = "tuantuan-auth-sync";

function scheduleAt(targetMs: number, callback: () => void): () => void {
  let timer: number | undefined;
  let cancelled = false;
  const arm = () => {
    if (cancelled) return;
    const remaining = targetMs - Date.now();
    if (remaining <= 0) {
      timer = window.setTimeout(() => {
        if (!cancelled) callback();
      }, 0);
      return;
    }
    timer = window.setTimeout(() => {
      if (cancelled) return;
      if (Date.now() >= targetMs) callback();
      else arm();
    }, Math.min(remaining, MAX_TIMEOUT_MS));
  };
  arm();
  return () => {
    cancelled = true;
    window.clearTimeout(timer);
  };
}

/** 管理页面的会话验证、固定到期时间和退出状态。 */
export function useAuthSession(apiBase: string, checkCookie: boolean, pauseRefresh = false) {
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
  const pauseRefreshRef = useRef(pauseRefresh);
  pauseRefreshRef.current = pauseRefresh;
  const persistentSessionRef = useRef<string | null>(null);
  const persistentFlagRef = useRef(false);
  const lastRefreshAttemptRef = useRef(0);
  const authenticated = verified?.token === token && verified.apiBase === apiBase ? verified : null;
  const bearerToken = token && !isCookieSessionReference(token) ? token : undefined;
  // 优先验证旧标签页的 Bearer；公共页面首次打开时延后探测 Cookie。
  const probeCookie = !bearerToken && checkCookie && checkedCookieApiBase !== apiBase && supportsCookieSession(apiBase);
  const restoring = !authenticated && Boolean(bearerToken || probeCookie);

  const reset = useCallback((message = "") => {
    clearStoredToken();
    persistentSessionRef.current = null;
    persistentFlagRef.current = false;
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
        const isPersistent = persistentFlagRef.current || (session.expiresAt !== null && session.expiresAt - Date.now() > 25 * 3600 * 1000);
        persistentFlagRef.current = false;
        if (isPersistent) {
          persistentSessionRef.current = session.token;
        }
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
      if (reason instanceof ApiError && reason.status === 403) {
        if (probeCookie) setCheckedCookieApiBase(apiBase);
        reset(reason.message || "该账号已被停用，请联系管理员");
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
      const detail = (event as CustomEvent<{ token?: string; message?: string }>).detail;
      if (detail?.token && detail.token === tokenRef.current && !logoutPending.current) {
        reset(detail.message || "登录状态已失效，请重新登录");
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
    const onPersistent = () => {
      persistentFlagRef.current = true;
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    window.addEventListener(SESSION_PERSISTENT_EVENT, onPersistent);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
      window.removeEventListener(SESSION_PERSISTENT_EVENT, onPersistent);
      window.removeEventListener("storage", onStorage);
    };
  }, [reset]);

  const expiresAt = authenticated?.expiresAt;
  useEffect(() => {
    if (expiresAt == null || !token) return;
    const expire = () => { if (tokenRef.current === token) reset("登录已到期，请重新登录"); };
    const cancelTimer = scheduleAt(expiresAt, expire);
    const onFocus = () => { if (Date.now() >= expiresAt) expire(); };
    window.addEventListener("focus", onFocus);
    return () => { cancelTimer(); window.removeEventListener("focus", onFocus); };
  }, [expiresAt, token, reset]);

  const acceptSession = useCallback((session: AuthSession) => {
    if (isCookieSessionReference(session.token)) {
      clearStoredToken();
      setCheckedCookieApiBase(apiBase);
      const isPersistent = persistentFlagRef.current || (session.expiresAt !== null && session.expiresAt - Date.now() > 25 * 3600 * 1000);
      persistentFlagRef.current = false;
      if (isPersistent) {
        persistentSessionRef.current = session.token;
      } else if (persistentSessionRef.current !== tokenRef.current) {
        persistentSessionRef.current = null;
      }
    } else {
      persistentFlagRef.current = false;
      persistentSessionRef.current = null;
      writeStoredToken(session.token);
    }
    tokenRef.current = session.token;
    setToken(session.token);
    setVerified({ ...session, apiBase });
    setRestoreError("");
    setRestoreNonce(0);
    setNotice("");
    setLogoutError("");
  }, [apiBase]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
    channel.onmessage = (event: MessageEvent<{ type?: string; apiBase?: string; payload?: unknown }>) => {
      if (pauseRefreshRef.current || event.data?.type !== "session-refreshed" || event.data.apiBase !== apiBase || !event.data.payload) return;
      try {
        persistentFlagRef.current = true;
        acceptSession(validateSession(event.data.payload, true));
      } catch {
        persistentFlagRef.current = false;
      }
    };
    return () => channel.close();
  }, [apiBase, acceptSession]);

  useEffect(() => {
    if (pauseRefresh || !authenticated || expiresAt == null || !token) return;
    if (!isCookieSessionReference(token) || persistentSessionRef.current !== token) return;
    const sevenDaysMs = 7 * 86_400_000;
    const minIntervalMs = 10 * 60_000;
    const tryRefresh = () => {
      if (tokenRef.current !== token) return;
      const remaining = expiresAt - Date.now();
      if (remaining <= 0 || remaining > sevenDaysMs) return;
      if (Date.now() - lastRefreshAttemptRef.current < minIntervalMs) return;
      lastRefreshAttemptRef.current = Date.now();
      void createApiClient(apiBase, token)("/auth/session/refresh", { method: "POST" })
        .then((payload) => {
          if (tokenRef.current !== token) return;
          const next = validateSession(payload, true);
          if (next.token === token) return;
          persistentFlagRef.current = true;
          persistentSessionRef.current = next.token;
          acceptSession(next);
          if (typeof BroadcastChannel !== "undefined") {
            const channel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
            channel.postMessage({ type: "session-refreshed", apiBase, payload });
            channel.close();
          }
        })
        .catch(() => {});
    };
    const cancelRefreshTimer = scheduleAt(expiresAt - sevenDaysMs, tryRefresh);
    window.addEventListener("focus", tryRefresh);
    return () => {
      cancelRefreshTimer();
      window.removeEventListener("focus", tryRefresh);
    };
  }, [apiBase, authenticated, expiresAt, pauseRefresh, token, acceptSession]);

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
      if (reason instanceof ApiError && (reason.status === 401 || reason.status === 403)) {
        reset(reason.status === 403 ? reason.message : "");
        return;
      }
      setLogoutError("退出未完成，请重新连接后重试。");
    } finally { logoutPending.current = false; setLogoutBusy(false); }
  }

  return {
    authenticated, restoring, restoreError, notice, logoutBusy, logoutError,
    acceptSession, updateSession, logout,
    retryRestore: () => { setRestoreError(""); setRestoreNonce((value) => value + 1); }
  };
}
