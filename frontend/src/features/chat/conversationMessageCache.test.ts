// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConversationMessageCache, type ChatMessagesPage } from "./conversationMessageCache";

function page(id: number): ChatMessagesPage {
  return {
    messages: [{ id, role: "user", content: `消息 ${id}`, created_at: "2026-12-16T00:00:00Z" }],
    has_more: false,
    next_before_id: null,
    remaining_count: 0,
  };
}

describe("createConversationMessageCache", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("evicts least recently used conversations beyond capacity", () => {
    const cache = createConversationMessageCache(2, 10_000);
    cache.set(1, page(101));
    cache.set(2, page(102));
    // Accessing 1 makes 2 the least recently used entry.
    expect(cache.get(1)?.messages[0].id).toBe(101);
    cache.set(3, page(103));
    expect(cache.get(1)).not.toBeNull();
    expect(cache.get(2)).toBeNull();
    expect(cache.get(3)).not.toBeNull();
  });

  it("deduplicates concurrent prefetch calls and skips when still fresh", async () => {
    vi.useFakeTimers();
    const cache = createConversationMessageCache(10, 5_000);
    let resolveLoad!: (value: ChatMessagesPage) => void;
    const loader = vi.fn(() => new Promise<ChatMessagesPage>((resolve) => {
      resolveLoad = resolve;
    }));

    const first = cache.prefetch(1, loader);
    const second = cache.prefetch(1, loader);
    expect(loader).toHaveBeenCalledTimes(1);
    resolveLoad(page(201));
    expect((await first)?.messages[0].id).toBe(201);
    expect((await second)?.messages[0].id).toBe(201);
    expect(cache.isFresh(1)).toBe(true);

    // Still fresh: does not trigger another loader call.
    await cache.prefetch(1, loader);
    expect(loader).toHaveBeenCalledTimes(1);

    // Stale or invalidated: triggers fresh load.
    vi.advanceTimersByTime(6_000);
    expect(cache.isFresh(1)).toBe(false);
    cache.invalidate(1);
    expect(cache.get(1)).toBeNull();
  });

  it("drops inflight prefetch and stale version writes after invalidate or clear", async () => {
    const cache = createConversationMessageCache(10, 15_000);
    let resolveFirst!: (value: ChatMessagesPage) => void;
    const first = cache.prefetch(1, () => new Promise<ChatMessagesPage>((resolve) => {
      resolveFirst = resolve;
    }));
    const staleVersion = cache.version(1);

    cache.invalidate(1);
    resolveFirst(page(301));
    expect(await first).toBeNull();
    expect(cache.get(1)).toBeNull();
    expect(cache.set(1, page(301), staleVersion)).toBe(false);
    expect(cache.get(1)).toBeNull();

    let resolveSecond!: (value: ChatMessagesPage) => void;
    const second = cache.prefetch(2, () => new Promise<ChatMessagesPage>((resolve) => {
      resolveSecond = resolve;
    }));
    cache.clear();
    resolveSecond(page(302));
    expect(await second).toBeNull();
    expect(cache.get(2)).toBeNull();
  });
});
