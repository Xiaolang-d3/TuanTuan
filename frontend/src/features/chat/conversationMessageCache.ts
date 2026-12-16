import type { ChatMessage } from "./types";

export type ChatMessagesPage = {
  messages: ChatMessage[];
  has_more: boolean;
  next_before_id: number | null;
  remaining_count: number;
};

type CacheEntry = {
  page: ChatMessagesPage;
  updatedAt: number;
};

/** 最近访问会话首页消息的 LRU 缓存，支持切换会话零白屏渲染与悬停去重预取。 */
export function createConversationMessageCache(maxEntries = 10, staleMs = 15_000) {
  const entries = new Map<number, CacheEntry>();
  const inflight = new Map<number, Promise<ChatMessagesPage | null>>();

  function touch(conversationId: number, entry: CacheEntry) {
    entries.delete(conversationId);
    entries.set(conversationId, entry);
  }

  function set(conversationId: number, page: ChatMessagesPage) {
    touch(conversationId, { page, updatedAt: Date.now() });
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  return {
    get(conversationId: number): ChatMessagesPage | null {
      const hit = entries.get(conversationId);
      if (!hit) return null;
      touch(conversationId, hit);
      return hit.page;
    },
    set,
    isFresh(conversationId: number): boolean {
      const hit = entries.get(conversationId);
      return Boolean(hit && Date.now() - hit.updatedAt < staleMs);
    },
    invalidate(conversationId: number) {
      entries.delete(conversationId);
    },
    clear() {
      entries.clear();
      inflight.clear();
    },
    prefetch(conversationId: number, loader: () => Promise<ChatMessagesPage>): Promise<ChatMessagesPage | null> {
      const hit = entries.get(conversationId);
      if (hit && Date.now() - hit.updatedAt < staleMs) return Promise.resolve(hit.page);
      const pending = inflight.get(conversationId);
      if (pending) return pending;
      const promise = loader()
        .then((page) => {
          set(conversationId, page);
          return page;
        })
        .catch(() => null)
        .finally(() => {
          if (inflight.get(conversationId) === promise) inflight.delete(conversationId);
        });
      inflight.set(conversationId, promise);
      return promise;
    },
  };
}
