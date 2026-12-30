const MAX_CACHE_ENTRIES = 120;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
let cacheBytes = 0;
// 共享下载最多 6 路，缩略图和预读至多占用 4 路，给当前详情和原文件保留余量。
const limits = { active: 6, thumbnail: 4, prefetch: 3 };
/** 当前预览优先于封面，空闲时才加载相邻页。 */
export type StudioPriority = keyof typeof limits;
type Download = {
  scope: string;
  controller: AbortController;
  result: Promise<Blob>;
  refs: number;
  priority: StudioPriority;
  start?: () => void;
};
const pending = new Map<string, Download>();

function scheduleDownloads() {
  let running = 0;
  const queue: Download[] = [];
  for (const task of pending.values()) {
    if (!task.start) running++;
    if (task.start && task.refs) queue.push(task);
  }
  queue.sort((a, b) => limits[b.priority] - limits[a.priority]);
  for (const task of queue) {
    if (running >= limits[task.priority]) break;
    running++;
    const start = task.start!;
    task.start = undefined;
    start();
  }
}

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

/** 同一用户和资源共享下载，最后一个使用者离开后取消。加载失败由调用方处理。 */
export function loadSharedStudioBlob(
  scope: string, id: string, load: (id: string, signal?: AbortSignal) => Promise<Blob>, signal?: AbortSignal,
  priority: StudioPriority = "active",
) {
  const key = cacheKey(scope, id);
  const request = pending.get(key) ?? createDownload();
  function createDownload(): Download {
    const controller = new AbortController();
    let start: () => void;
    const result = new Promise<Blob>((resolve, reject) => {
      const cancel = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", cancel, { once: true });
      start = () => {
        controller.signal.removeEventListener("abort", cancel);
        resolve(load(id, controller.signal));
      };
    }).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key);
      scheduleDownloads();
    });
    return { scope, controller, refs: 0, priority, result, start: start! };
  }
  if (limits[priority] > limits[request.priority]) request.priority = priority;
  pending.set(key, request);
  request.refs += 1;
  scheduleDownloads();
  signal?.addEventListener("abort", () => {
    request.refs -= 1;
    // 翻页时预读组件和主图在同一轮提交中交接请求。
    queueMicrotask(() => {
      if (request.refs || pending.get(key) !== request) return;
      pending.delete(key);
      request.controller.abort();
      scheduleDownloads();
    });
  }, { once: true });
  return request.result;
}

function evictIdleEntries() {
  if (cache.size <= MAX_CACHE_ENTRIES && cacheBytes <= MAX_CACHE_BYTES) return;
  for (const [key, slot] of cache.entries()) {
    if (cache.size <= MAX_CACHE_ENTRIES && cacheBytes <= MAX_CACHE_BYTES) break;
    if (slot.refs > 0) continue;
    cache.delete(key);
    cacheBytes -= slot.entry.blob.size;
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
    cacheBytes -= previous.entry.blob.size;
    if (previous.refs === 0) {
      URL.revokeObjectURL(previous.entry.url);
    }
  }
  const entry: CachedStudioBlob = { id, blob, url: URL.createObjectURL(blob) };
  cacheBytes += blob.size;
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
  for (const [key, request] of pending) {
    if (scope !== undefined && request.scope !== scope) continue;
    pending.delete(key);
    request.controller.abort();
  }
  scheduleDownloads();
  for (const [key, value] of cache.entries()) {
    if (scope !== undefined && value.scope !== scope) continue;
    cache.delete(key);
    cacheBytes -= value.entry.blob.size;
    URL.revokeObjectURL(value.entry.url);
  }
}
