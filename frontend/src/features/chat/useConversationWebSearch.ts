import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import type { WebSearchOptions } from "./types";
import { defaultWebSearchOptions, readWebSearchOptions } from "./webSearchOptions";
import { writeStorageItem } from "../../storage";

type Account = { id?: number; email: string };

const off = defaultWebSearchOptions();

function restore(value: string | null): WebSearchOptions {
  if (value === "true") return { ...off, enabled: true, strategy: "auto" };
  if (!value || value === "false") return off;
  try { return readWebSearchOptions(JSON.parse(value)); } catch { return off; }
}

/** 按服务地址、账号和会话保存联网条件，返回当前选择及开关与条件更新方法。 */
export function useConversationWebSearch(apiBase: string, user: Account, conversationId: number | null) {
  const storageKey = (id: number | null) => id === null ? null : `tuantuan-conversation-web-search:${JSON.stringify([
    apiBase, user.id ?? user.email.toLowerCase(), id,
  ])}`;
  const key = storageKey(conversationId);
  const cacheRef = useRef(new Map<string, WebSearchOptions>());
  const [, setRevision] = useState(0);
  const subscribe = useCallback((notify: () => void) => {
    function onStorage(event: StorageEvent) {
      try { if (event.storageArea && event.storageArea !== window.localStorage) return; } catch { return; }
      if (event.key === null) {
        cacheRef.current.clear();
        notify();
        return;
      }
      cacheRef.current.delete(event.key);
      if (!key || event.key !== key) return;
      if (event.newValue !== null) cacheRef.current.set(key, restore(event.newValue));
      notify();
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key]);
  function getSnapshot() {
    if (!key) return off;
    const cached = cacheRef.current.get(key);
    if (cached !== undefined) return cached;
    let initial = off;
    try { initial = restore(window.localStorage.getItem(key)); } catch { initial = off; }
    cacheRef.current.set(key, initial);
    return initial;
  }
  const options = useSyncExternalStore(subscribe, getSnapshot, () => off);

  function setOptions(next: WebSearchOptions, targetConversationId = conversationId) {
    const targetKey = storageKey(targetConversationId);
    if (!targetKey) return;
    writeStorageItem(targetKey, JSON.stringify(next));
    cacheRef.current.set(targetKey, next);
    setRevision((revision) => revision + 1);
  }

  function setEnabled(enabled: boolean, targetConversationId = conversationId) {
    setOptions({ ...(targetConversationId === conversationId ? options : off), enabled }, targetConversationId);
  }

  return { enabled: options.enabled, options, setEnabled, setOptions };
}
