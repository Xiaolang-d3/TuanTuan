export type PageKey = string;
type PageLoader = () => Promise<unknown>;
type IdleScheduler = (callback: () => void) => void;

export function createPagePrefetcher(loaders: Record<PageKey, PageLoader>) {
  const requested = new Map<PageKey, Promise<unknown>>();

  function prefetch(page: PageKey): Promise<void> {
    const loader = loaders[page];
    if (!loader) return Promise.resolve();
    const pending = requested.get(page);
    if (pending) return pending.then(() => undefined);
    // 预取失败不阻塞用户点击，也不让失败的 Promise 永久占据缓存。
    const request = loader().catch(() => { requested.delete(page); });
    requested.set(page, request);
    return request.then(() => undefined);
  }

  function prefetchWhenIdle(pages: PageKey[], schedule: IdleScheduler) {
    schedule(() => {
      for (const page of pages) void prefetch(page);
    });
  }

  return { prefetch, prefetchWhenIdle };
}
