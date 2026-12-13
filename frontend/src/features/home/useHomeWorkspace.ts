import { useCallback, useEffect, useRef, useState } from "react";
import type { FetchJson, HomeWorkspaceResponse } from "./types";

const POLL_INTERVAL_MS = 30_000;
const FOCUS_DEBOUNCE_MS = 3_000;
const workspaceCache = new WeakMap<FetchJson, HomeWorkspaceResponse>();

type WorkspaceSession = {
  active: boolean;
  inFlight: boolean;
  hasRunningJobs: boolean;
  lastFocusAt: number;
  queue: Promise<void>;
  timer: number | null;
  controller: AbortController | null;
  refreshTask: Promise<void> | null;
  request: () => Promise<void>;
  syncPoll: () => void;
};

function errorMessage(reason: unknown) {
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === "string" && reason.trim()) return reason;
  return "工作区信息请求失败，请重试";
}

export function useHomeWorkspace(fetchJson: FetchJson, enabled = true) {
  const [workspace, setWorkspace] = useState<HomeWorkspaceResponse | null>(() => workspaceCache.get(fetchJson) ?? null);
  const [loading, setLoading] = useState(() => !workspaceCache.has(fetchJson));
  const [error, setError] = useState<string | null>(null);
  const sessionRef = useRef<WorkspaceSession | null>(null);
  const enabledRef = useRef(enabled);

  useEffect(() => {
    const cached = workspaceCache.get(fetchJson) ?? null;
    const session: WorkspaceSession = {
      active: true,
      inFlight: false,
      hasRunningJobs: (cached?.jobs.running.length ?? 0) > 0,
      lastFocusAt: -Infinity,
      queue: Promise.resolve(),
      timer: null,
      controller: null,
      refreshTask: null,
      request: async () => undefined,
      syncPoll: () => undefined,
    };
    sessionRef.current = session;
    setWorkspace(cached);
    setLoading(!cached);
    setError(null);

    const clearPoll = () => {
      if (session.timer !== null) window.clearTimeout(session.timer);
      session.timer = null;
    };

    const schedulePoll = () => {
      if (!session.active || !enabledRef.current || document.hidden || !session.hasRunningJobs || session.timer !== null) return;
      session.timer = window.setTimeout(() => {
        session.timer = null;
        void session.request();
      }, POLL_INTERVAL_MS);
    };

    session.syncPoll = () => {
      if (!session.active) return;
      if (!enabledRef.current || document.hidden) {
        clearPoll();
        return;
      }
      schedulePoll();
    };

    session.request = () => {
      const task = session.queue.then(async () => {
        if (!session.active) return;
        clearPoll();
        const controller = new AbortController();
        session.controller = controller;
        session.inFlight = true;
        setError(null);
        try {
          const snapshot = await fetchJson<HomeWorkspaceResponse>("/home/workspace", { signal: controller.signal });
          if (!session.active) return;
          workspaceCache.set(fetchJson, snapshot);
          session.hasRunningJobs = snapshot.jobs.running.length > 0;
          setWorkspace(snapshot);
          setLoading(false);
          schedulePoll();
        } catch (reason) {
          if (!session.active) return;
          // Keep the previous workspace visible; the next focus or manual refresh retries.
          setLoading(false);
          setError(errorMessage(reason));
        } finally {
          session.inFlight = false;
          session.controller = null;
        }
      });
      session.queue = task.catch(() => undefined);
      return task;
    };

    const handleFocus = () => {
      if (!session.active || !enabledRef.current || document.hidden || session.inFlight) return;
      const now = Date.now();
      if (now - session.lastFocusAt < FOCUS_DEBOUNCE_MS) return;
      session.lastFocusAt = now;
      void session.request();
    };
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", session.syncPoll);

    void session.request();
    return () => {
      session.active = false;
      clearPoll();
      session.controller?.abort();
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", session.syncPoll);
      if (sessionRef.current === session) sessionRef.current = null;
    };
  }, [fetchJson]);

  useEffect(() => {
    enabledRef.current = enabled;
    sessionRef.current?.syncPoll();
  }, [enabled]);

  const refresh = useCallback((): Promise<void> => {
    const session = sessionRef.current;
    if (!session?.active) return Promise.resolve();
    if (session.refreshTask) return session.refreshTask;
    const task = session.request();
    session.refreshTask = task;
    void task.finally(() => {
      if (session.refreshTask === task) session.refreshTask = null;
    });
    return task;
  }, []);

  return { workspace, loading, error, refresh };
}
