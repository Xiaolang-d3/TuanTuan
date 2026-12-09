import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { writeStorageItem } from "../../storage";

type Account = { id?: number; email: string };

export function useConversationWebSearch(apiBase: string, user: Account, conversationId: number | null) {
  const storageKey = (id: number | null) => id === null ? null : `tuantuan-conversation-web-search:${JSON.stringify([
    apiBase, user.id ?? user.email.toLowerCase(), id,
  ])}`;
  const key = storageKey(conversationId);
  const cacheRef = useRef(new Map<string, boolean>());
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
      if (event.newValue !== null) cacheRef.current.set(key, event.newValue === "true");
      notify();
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key]);
  function getSnapshot() {
    if (!key) return false;
    const cached = cacheRef.current.get(key);
    if (cached !== undefined) return cached;
    let initial = false;
    try { initial = window.localStorage.getItem(key) === "true"; } catch { initial = false; }
    cacheRef.current.set(key, initial);
    return initial;
  }
  const enabled = useSyncExternalStore(subscribe, getSnapshot, () => false);

  function setEnabled(next: boolean, targetConversationId = conversationId) {
    const targetKey = storageKey(targetConversationId);
    if (!targetKey) return;
    writeStorageItem(targetKey, String(next));
    cacheRef.current.set(targetKey, next);
    setRevision((revision) => revision + 1);
  }

  return { enabled, setEnabled };
}
