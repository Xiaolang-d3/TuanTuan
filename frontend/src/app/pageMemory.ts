import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import { readStorageItem, removeStorageItem, writeStorageItem } from "../storage";

/** 当前账号的页面状态，临时快照与运行中的对象只保存在内存中。 */
export const PageMemory = createContext<Map<string, unknown> | null>(null);

/** 按账号和服务隔离当前标签页的现场。刷新前集中写入，滚动和输入期间只更新内存。 */
export function usePageMemory(scope: string) {
  const key = "tuantuan:page-memory:v1:" + scope;
  const memory = useMemo(() => {
    const stored = readStorageItem(key, "sessionStorage");
    if (stored) {
      try {
        const entries: [string, unknown][] = JSON.parse(stored);
        return new Map(entries.filter(([name, value]) => {
          if (typeof name !== "string" || name.startsWith("works.snapshot")) return false;
          if (name === "recent.chat") return Array.isArray(value) && value.every(Number.isInteger);
          if (/^desk\.(order|pinned|source)\./.test(name) && !name.endsWith(".scroll")) return Array.isArray(value);
          if (name.startsWith("chat.count.")) return typeof value === "number" && value > 0 && Number.isSafeInteger(value);
          return /^(home|works|chat|files|desk|scroll)\./.test(name);
        }));
      } catch {
        removeStorageItem(key, "sessionStorage");
      }
    }
    return new Map<string, unknown>();
  }, [key]);
  useLayoutEffect(() => {
    function save() {
      const entries = Array.from(memory).filter(([id]) => !id.startsWith("works.snapshot") && !id.startsWith("live."));
      if (!entries.length) return removeStorageItem(key, "sessionStorage");
      if (!writeStorageItem(key, JSON.stringify(entries), "sessionStorage")) {
        // 超大工作台副本不挤掉轻量布局；正文草稿仍由原有存储负责。
        writeStorageItem(key, JSON.stringify(entries.filter(([id]) => !id.startsWith("desk.tabs."))), "sessionStorage");
      }
    }
    const hidden = () => { if (document.hidden) save(); };
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [memory, key]);
  return { memory, clear: () => {
    memory.clear();
    removeStorageItem(key, "sessionStorage");
  } };
}

/** 用页面专属键保存浏览偏好，返回与 useState 相同的值和更新方法。 */
export function usePageState<T>(key: string, initial: T) {
  const memory = useContext(PageMemory);
  const state = useState<T>(() => memory?.has(key) ? memory.get(key) as T : initial);
  const value = state[0];
  useLayoutEffect(() => {
    memory?.set(key, value);
  }, [key, value, memory]);
  return state;
}

/** 按路由记录滚动距离，等待异步内容撑开布局；用户主动滚动时立即停止恢复。 */
export function usePageScroll(memory: Map<string, unknown> | null, key: string, content: RefObject<HTMLElement | null>, nested = false) {
  useLayoutEffect(() => {
    const area = content.current;
    const scroller = nested ? area : document.scrollingElement;
    if (!area || !scroller || !memory) return;
    const id = "scroll." + key;
    const target = Number(memory.get(id) ?? 0);
    const events = nested ? scroller : window;
    const save = () => memory.set(id, scroller.scrollTop);
    // 骨架屏高度不代表实际内容高度，等待首批作品填充后再定位。
    const grid = nested ? area.querySelector(".studio-grid") : null;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(restore);
    const timer = window.setTimeout(finish, 3000);
    function finish() {
      clearTimeout(timer);
      observer?.disconnect();
      events.removeEventListener("wheel", finish);
      events.removeEventListener("touchstart", finish);
      events.removeEventListener("pointerdown", finish);
      window.removeEventListener("keydown", finish);
      events.addEventListener("scroll", save, { passive: true });
    }
    function restore() {
      if (target && grid && !grid.childElementCount) return;
      scroller!.scrollTop = target;
      if (scroller!.scrollTop >= target - 1) finish();
    }
    events.addEventListener("wheel", finish, { passive: true });
    events.addEventListener("touchstart", finish, { passive: true });
    events.addEventListener("pointerdown", finish, { passive: true });
    window.addEventListener("keydown", finish);
    observer?.observe(grid ?? area);
    restore();
    return () => {
      finish();
      events.removeEventListener("scroll", save);
    };
  }, [memory, key, content, nested]);
}

/** 恢复作品页内部滚动容器，返回容器引用。 */
export function useGalleryScroll(filter: string) {
  const memory = useContext(PageMemory);
  const ref = useRef<HTMLDivElement>(null);
  usePageScroll(memory, "works." + filter, ref, true);
  return ref;
}
