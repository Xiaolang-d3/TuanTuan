import { subscribeAssistantText } from "./assistantStream";
import { PageMemory } from "../../app/pageMemory";
import { useContext, useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage } from "./types";

/** 记录各对话阅读位置，自动跟随与用户主动跳转分别使用即时和平滑滚动。 */
export function useConversationScroll(conversationId: number | null, messages: ChatMessage[], suspended = false) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const fallback = useRef(new Map<string, unknown>());
  const positions = useContext(PageMemory) ?? fallback.current;
  const key = "chat.position." + conversationId;
  const following = useRef(true);
  const jump = useRef<{ target: number; top: number } | undefined>(undefined);
  type Position = { top: number; id?: string; offset: number };
  const pending = useRef<Position | undefined>(undefined);
  const windowRef = useRef<((id: number, ready: (row: HTMLElement) => void) => void) | null>(null);
  const reveal = useCallback((id: number, ready: (row: HTMLElement) => void) => {
    if (windowRef.current) return windowRef.current(id, ready);
    const row = contentRef.current?.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    if (row) ready(row);
  }, []);
  const previous = useRef<{
    conversationId: number | null;
    firstId: number | undefined;
    count: number;
    height: number;
    items: ChatMessage[];
  }>({ conversationId, firstId: messages[0]?.id, count: 0, height: 0, items: [] });
  const [away, setAway] = useState(false);
  const [unread, setUnread] = useState(false);
  const tail = messages.at(-1);
  useLayoutEffect(() => subscribeAssistantText(tail, () => {
    if (!following.current) setUnread(true);
  }), [tail]);
  const followOutput = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    pending.current = undefined;
    jump.current = undefined;
    if (conversationId) positions.delete(key);
    following.current = true;
    viewport.scrollTop = viewport.scrollHeight;
    setAway(false);
    setUnread(false);
  }, [conversationId, positions, key]);
  // 发送新问题后只跟随到该提问抵达视口顶部，之后停在原处，让用户从回答开头读起；
  // 后续输出只标记未读，由“回到最新”继续跟随。
  const anchored = useRef(false);
  // 布局副作用先于 previous 更新执行，这里读取本次渲染的消息。
  const latest = useRef(messages);
  latest.current = messages;
  const settle = useCallback(() => {
    const viewport = viewportRef.current;
    const id = anchored.current ? latest.current.filter(message => message.role === "user").at(-1)?.id : undefined;
    // 虚拟列表未挂载该行时退回到底部跟随。
    const row = id === undefined ? null : contentRef.current?.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    if (!viewport || !row) return followOutput();
    // 减去对话区顶部内边距，提问不贴边。
    const target = viewport.scrollTop + row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 16;
    if (viewport.scrollHeight - viewport.clientHeight <= target) return followOutput();
    anchored.current = false;
    following.current = false;
    viewport.scrollTop = target;
    setAway(true);
  }, [followOutput]);
  const jumpToLatest = useCallback(() => {
    anchored.current = false;
    const viewport = viewportRef.current;
    if (windowRef.current || !viewport || !window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches || !viewport.scrollTo) {
      followOutput();
      return;
    }
    // 平滑滚动的目标不会随流式内容增长，抵达原终点后再补齐新增内容。
    jump.current = { target: viewport.scrollHeight - viewport.clientHeight, top: viewport.scrollTop };
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
  }, [followOutput]);
  const restoreAnchor = useCallback((viewport: HTMLElement, saved: Position) => {
    if (!viewport.clientHeight) return;
    // ThreadPrimitive 在父组件布局完成后才插入历史消息，等待内容真正撑开。
    if (viewport.scrollHeight <= viewport.clientHeight && !viewport.querySelector("[data-message-id]")) return;
    const anchor = saved.id && viewport.querySelector<HTMLElement>('[data-message-id="' + Number(saved.id) + '"]');
    if (!anchor && saved.id && windowRef.current && pending.current) return;
    viewport.scrollTop = anchor
      ? viewport.scrollTop + anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top - saved.offset
      : saved.top;
    saved.top = viewport.scrollTop;
    if (!pending.current) return;
    pending.current = undefined;
    setAway(true);
    setUnread(false);
  }, []);
  const onScroll = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    if (!viewport.clientHeight || pending.current) return;
    // 仅容忍分数像素，避免用户轻微上滚阅读时被后续输出拉回。
    const atBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1;
    if (jump.current && viewport.scrollTop < jump.current.top) jump.current = undefined;
    if (jump.current) {
      if (atBottom || viewport.scrollTop >= jump.current.target - 1) return followOutput();
      jump.current.top = viewport.scrollTop;
    }
    if (conversationId && previous.current.count) {
      if (atBottom) positions.delete(key);
      if (!atBottom) {
        // 延迟排版、分屏宽度变化时像素距离不再可靠，同时记录视口内的消息与相对位置。
        const rect = viewport.getBoundingClientRect();
        // 用户气泡仅占右侧，命中测试可能点到空白。按纵坐标二分定位，不遍历整段对话。
        const rows = contentRef.current!.querySelectorAll<HTMLElement>("[data-message-id]");
        const y = rect.top + rect.height / 2;
        let low = 0;
        let high = rows.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          const before = rows[mid].getBoundingClientRect().bottom < y;
          low = before ? mid + 1 : low;
          high = before ? high : mid;
        }
        const anchor = rows[low];
        positions.set(key, { top: viewport.scrollTop, id: anchor?.dataset.messageId, offset: anchor ? anchor.getBoundingClientRect().top - rect.top : 0 });
      }
    }
    following.current = atBottom;
    // 用户主动离开底部后不再按提问定位，之后回到底部即恢复普通跟随。
    if (!atBottom) anchored.current = false;
    setAway(!atBottom);
    if (atBottom) setUnread(false);
  }, [conversationId, positions, key, followOutput]);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const old = previous.current;
    const initial = old.conversationId !== conversationId || old.count === 0;
    const prepended = !initial && messages[0]?.id !== old.firstId && messages.some(message => message.id === old.firstId);
    if (initial || prepended) anchored.current = false;
    if (initial) {
      jump.current = undefined;
      // 消息异步加载前，空视口的 ResizeObserver 不能清除上次保存的锚点。
      pending.current = conversationId ? positions.get(key) as Position | undefined : undefined;
      following.current = !pending.current;
      if (!pending.current) followOutput();
      if (pending.current) {
        setAway(false);
        setUnread(false);
      }
      if (messages.length && pending.current) {
        if (!messages.some(message => String(message.id) === pending.current?.id)) pending.current.id = undefined;
        restoreAnchor(viewport, pending.current);
      }
    }
    if (prepended) {
      const saved = positions.get(key) as Position | undefined;
      if (saved?.id) restoreAnchor(viewport, saved);
      if (!saved?.id) {
        viewport.scrollTop += viewport.scrollHeight - old.height;
        if (saved) saved.top = viewport.scrollTop;
      }
    }
    if (!initial && !prepended) {
      // 新追加的消息里有用户提问即刚发送的问题；乐观消息换成正式 id 时条数不变，不会再次定位。
      if (following.current && messages.slice(old.items.length).some(message => message.role === "user")) {
        anchored.current = true;
      }
      if (following.current && !suspended) settle();
      if (!following.current && (old.items.length !== messages.length
        || old.items.at(-1)?.content !== messages.at(-1)?.content
        || messages.some((message, index) => old.items[index]?.id !== message.id || old.items[index]?.content !== message.content))) {
        setUnread(true);
      }
    }
    previous.current = {
      conversationId,
      firstId: messages[0]?.id,
      count: messages.length,
      height: viewport.scrollHeight,
      items: messages
    };
  }, [conversationId, messages, followOutput, settle, suspended, positions, key, restoreAnchor]);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      if (!previous.current.count) return;
      const viewport = viewportRef.current!;
      const saved = positions.get(key) as Position | undefined;
      // 上方富文本完成排版后校准同一条消息；用户已经滚动时不抢回位置。
      if (pending.current) restoreAnchor(viewport, pending.current);
      if (!following.current && !suspended && saved?.id && saved.top === viewport.scrollTop && previous.current.height !== viewport.scrollHeight) {
        restoreAnchor(viewport, saved);
      }
      if (following.current && !suspended) settle();
      previous.current.height = viewport.scrollHeight;
    });
    observer.observe(content);
    if (viewportRef.current) observer.observe(viewportRef.current);
    return () => observer.disconnect();
  }, [settle, suspended, positions, key, restoreAnchor]);
  const restorePosition = useCallback((top: number) => {
    if (viewportRef.current) viewportRef.current.scrollTop = top;
    onScroll();
  }, [onScroll]);
  const saved = positions.get(key) as Position | undefined;
  return { viewportRef, contentRef, away, unread, onScroll, jumpToLatest, restorePosition,
    reveal, windowRef, anchorId: saved?.id, following };
}
