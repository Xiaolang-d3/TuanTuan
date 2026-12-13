import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage } from "./types";

/** Follow output only while the reader stays near the bottom. */
export function useConversationScroll(conversationId: number | null, messages: ChatMessage[], suspended = false) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<number, number>());
  const following = useRef(true);
  const previous = useRef<{
    conversationId: number | null;
    firstId: number | undefined;
    count: number;
    height: number;
    items: ChatMessage[];
  }>({ conversationId, firstId: messages[0]?.id, count: 0, height: 0, items: [] });
  const [away, setAway] = useState(false);
  const [unread, setUnread] = useState(false);
  const jumpToLatest = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    if (conversationId) positions.current.delete(conversationId);
    following.current = true;
    viewport.scrollTop = viewport.scrollHeight;
    setAway(false);
    setUnread(false);
  }, [conversationId]);
  const onScroll = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const atBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 64;
    if (conversationId && previous.current.count) {
      if (atBottom) positions.current.delete(conversationId);
      if (!atBottom) positions.current.set(conversationId, viewport.scrollTop);
    }
    following.current = atBottom;
    setAway(!atBottom);
    if (atBottom) setUnread(false);
  }, [conversationId]);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const old = previous.current;
    const contentChanged = !following.current && (old.items.length !== messages.length
      || messages.some((message, index) => old.items[index]?.id !== message.id || old.items[index]?.content !== message.content));
    if (old.conversationId !== conversationId || old.count === 0) {
      const saved = conversationId ? positions.current.get(conversationId) : undefined;
      if (saved === undefined) jumpToLatest();
      if (saved !== undefined && messages.length > 0) {
        viewport.scrollTop = saved;
        following.current = false;
        setAway(true);
        setUnread(false);
      }
    }
    else if (messages[0]?.id !== old.firstId && messages.some((message) => message.id === old.firstId)) {
      // Loading older history should keep the same visible text in place.
      viewport.scrollTop += viewport.scrollHeight - old.height;
    } else if (following.current && !suspended) jumpToLatest();
    else if (contentChanged) setUnread(true);
    previous.current = {
      conversationId,
      firstId: messages[0]?.id,
      count: messages.length,
      height: viewport.scrollHeight,
      items: messages
    };
  }, [conversationId, messages, jumpToLatest, suspended]);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      if (following.current && !suspended) jumpToLatest();
      if (viewportRef.current) previous.current.height = viewportRef.current.scrollHeight;
    });
    observer.observe(content);
    if (viewportRef.current) observer.observe(viewportRef.current);
    return () => observer.disconnect();
  }, [jumpToLatest, suspended]);
  const restorePosition = useCallback((top: number) => {
    if (viewportRef.current) viewportRef.current.scrollTop = top;
    onScroll();
  }, [onScroll]);
  return { viewportRef, contentRef, away, unread, onScroll, jumpToLatest, restorePosition };
}
