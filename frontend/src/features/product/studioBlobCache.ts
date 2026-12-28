const MAX_CACHE_ENTRIES = 120;

export type CachedStudioBlob = {
  id: string;
  blob: Blob;
  url: string;
};

type CacheSlot = {
  scope: string;
  entry: CachedStudioBlob;
  refs: number;
};

const cache = new Map<string, CacheSlot>();

function cacheKey(scope: string, id: string) {
  return `${scope}\0${id}`;
}

function evictIdleEntries() {
  if (cache.size <= MAX_CACHE_ENTRIES) return;
  for (const [key, slot] of cache.entries()) {
    if (cache.size <= MAX_CACHE_ENTRIES) break;
    if (slot.refs > 0) continue;
    cache.delete(key);
    URL.revokeObjectURL(slot.entry.url);
  }
}

/** 仅读取当前作用域内已缓存的 Blob（无副作用，适用于渲染阶段初值）。 */
export function peekCachedStudioBlob(scope: string, id: string): CachedStudioBlob | null {
  return cache.get(cacheKey(scope, id))?.entry ?? null;
}

/** 命中缓存并增加引用计数、刷新 LRU 顺序，避免在视图挂载期间被淘汰释放。 */
export function retainStudioBlob(scope: string, id: string): CachedStudioBlob | null {
  const key = cacheKey(scope, id);
  const hit = cache.get(key);
  if (!hit) return null;
  hit.refs += 1;
  cache.delete(key);
  cache.set(key, hit);
  return hit.entry;
}

/** 写入或复用缓存条目并持有引用，超限时仅淘汰空闲的旧条目。 */
export function putAndRetainStudioBlob(
  scope: string,
  id: string,
  blob: Blob,
  replace = false,
): CachedStudioBlob {
  const key = cacheKey(scope, id);
  const previous = cache.get(key);
  if (previous) {
    if (previous.refs > 0 && !replace) {
      previous.refs += 1;
      cache.delete(key);
      cache.set(key, previous);
      return previous.entry;
    }
    cache.delete(key);
    if (previous.refs === 0) {
      URL.revokeObjectURL(previous.entry.url);
    }
  }
  const entry: CachedStudioBlob = { id, blob, url: URL.createObjectURL(blob) };
  cache.set(key, { scope, entry, refs: (previous?.refs ?? 0) + 1 });
  evictIdleEntries();
  return entry;
}

/** 释放单个引用，引用归零后允许 LRU 按需回收空闲 ObjectURL。 */
export function releaseStudioBlob(scope: string, id: string) {
  const key = cacheKey(scope, id);
  const slot = cache.get(key);
  if (!slot) return;
  slot.refs = Math.max(0, slot.refs - 1);
  evictIdleEntries();
}

/** 清除指定作用域或全部会话缓存，并强制释放所有 ObjectURL（如退出登录）。 */
export function clearStudioBlobCache(scope?: string) {
  for (const [key, value] of cache.entries()) {
    if (scope !== undefined && value.scope !== scope) continue;
    cache.delete(key);
    URL.revokeObjectURL(value.entry.url);
  }
}
