import { ThreadPrimitive, useAuiState } from "@assistant-ui/react";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { CodeBlockMemory, DeferHistory } from "../../features/chat/ChatMarkdown";
import type { ChatMessage } from "../../features/chat/types";
import type { useConversationScroll } from "../../features/chat/useConversationScroll";

type Renderer = NonNullable<ComponentProps<typeof ThreadPrimitive.Messages>["children"]>;
const RenderMessage = createContext<Renderer | null>(null);

function Message() {
  const render = useContext(RenderMessage)!;
  const message = useAuiState(state => state.message);
  return render({ message });
}

const components = { Message };

/** 以消息 ID 保持阅读窗口。仅挂载视口附近、正在操作和最新的消息。 */
export function VirtualMessages({ messages, scrolling, children }: {
  messages: ChatMessage[];
  scrolling: ReturnType<typeof useConversationScroll>;
  children: Renderer;
}) {
  const policy = useContext(DeferHistory);
  const { viewportRef, windowRef, following, onScroll } = scrolling;
  const root = useRef<HTMLDivElement>(null);
  const [heights] = useState(() => new Map<number, number>());
  const [code] = useState(() => new Map<number, Map<number, { expanded: boolean; wrapped: boolean }>>());
  const [range, setRange] = useState(() => ({ id: Number(scrolling.anchorId), size: 12 }));
  const previousRange = useRef(range);
  const [selection, setSelection] = useState<number[]>([]);
  useEffect(() => {
    function syncSelection() {
      const selected = window.getSelection();
      // 只保留当前窗口中与选区相交的行，避免跨消息复制时丢失中间内容。
      const ids = !selected || selected.isCollapsed || !root.current ? [] :
        Array.from(root.current.querySelectorAll<HTMLElement>("[data-row]"))
          .filter(row => selected.containsNode(row, true)).map(row => Number(row.dataset.row));
      setSelection(current => current.length === ids.length && current.every((id, i) => id === ids[i]) ? current : ids);
    }
    document.addEventListener("selectionchange", syncSelection);
    return () => document.removeEventListener("selectionchange", syncSelection);
  }, []);
  const [focused, setFocused] = useState<number>();
  const [gap, setGap] = useState(16);
  const [revision, setRevision] = useState(0);
  const [jump, setJump] = useState<{ id: number; ready: (row: HTMLElement) => void }>();
  const layout = useMemo(() => {
    const offsets = [0];
    const indices = new Map<number, number>();
    messages.forEach((message, index) => {
      indices.set(message.id, index);
      const estimate = message.role === "user" ? 72 : 180 + Math.min(1000, message.content.length / 2);
      offsets.push(offsets[index] + (heights.get(message.id) ?? estimate) + gap);
    });
    return { offsets, indices };
  }, [messages, heights, gap, revision]);
  const { offsets, indices } = layout;
  const last = messages.length - 1;
  const center = indices.get(range.id) ?? last;
  const start = Math.max(0, Math.min(center - 5, messages.length - range.size));
  const end = Math.min(messages.length, start + range.size);
  const visible = new Set(Array.from({ length: end - start }, (_, i) => start + i));
  visible.add(last);
  for (const id of selection) if (indices.has(id)) visible.add(indices.get(id)!);
  if (focused !== undefined && indices.has(focused)) visible.add(indices.get(focused)!);

  useLayoutEffect(() => {
    windowRef.current = (id, ready) => {
      setRange(current => ({ ...current, id }));
      setJump({ id, ready });
    };
    return () => { windowRef.current = null; };
  }, [windowRef]);
  useEffect(() => {
    // 大幅拖动滚动条时，原生 scroll 先于新窗口挂载，等待父级视口 ref 就绪后重取锚点。
    if (previousRange.current === range) return;
    previousRange.current = range;
    onScroll();
  }, [range, onScroll]);
  useLayoutEffect(() => {
    if (!jump) return;
    const row = root.current!.querySelector<HTMLElement>(`[data-message-id="${jump.id}"]`);
    if (row) jump.ready(row);
    setJump(undefined);
  }, [jump]);

  useEffect(() => {
    const viewport = viewportRef.current!;
    const list = root.current!;
    function update() {
      if (!viewport.clientHeight) return;
      const top = viewport.getBoundingClientRect().top - list.getBoundingClientRect().top;
      const locate = (y: number) => {
        let low = 0;
        let high = last;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (offsets[mid + 1] <= y) low = mid + 1;
          if (offsets[mid + 1] > y) high = mid;
        }
        return low;
      };
      const first = locate(top);
      const bottom = locate(top + viewport.clientHeight);
      // 保留上下缓冲区，只有接近窗口边缘时才替换节点。
      if ((start === 0 || first >= start + 2) && (end > last || bottom < end - 2)) return;
      const size = Math.max(12, bottom - first + 11);
      setRange(previous => previous.id === messages[first].id && previous.size === size ? previous : { id: messages[first].id, size });
    }
    const observer = new ResizeObserver(entries => {
      const spacing = parseFloat(getComputedStyle(list).rowGap);
      if (Number.isFinite(spacing)) setGap(spacing);
      let changed = false;
      for (const entry of entries) {
        if (entry.target === viewport) continue;
        const id = Number((entry.target as HTMLElement).dataset.row);
        const height = entry.contentRect.height;
        if (!height || heights.get(id) === height) continue;
        heights.set(id, height);
        // 最后一行没有后继行，流式增高无需重建之前的所有位置。
        if (id !== messages[last].id) changed = true;
      }
      if (changed) setRevision(n => n + 1);
      if (!changed) update();
    });
    observer.observe(viewport);
    list.querySelectorAll("[data-row]").forEach(row => observer.observe(row));
    viewport.addEventListener("scroll", update, { passive: true });
    if (revision && !following.current) update();
    return () => {
      observer.disconnect();
      viewport.removeEventListener("scroll", update);
    };
  }, [viewportRef, messages, offsets, last, start, end, focused, selection, heights, revision, following]);

  const rows = [...visible].sort((a, b) => a - b);
  return <RenderMessage.Provider value={children}>
    <div ref={root} data-first={start} style={{ display: "grid", rowGap: "inherit", minWidth: 0 }}
      onFocusCapture={event => setFocused(Number(event.target.closest<HTMLElement>("[data-row]")?.dataset.row))}
      onBlurCapture={() => setFocused(undefined)}>
      {rows.map((index, position) => {
        const id = messages[index].id;
        const previousEnd = position ? rows[position - 1] + 1 : 0;
        if (!code.has(id)) code.set(id, new Map());
        return <div key={id} data-row={id} style={{ minWidth: 0, marginTop: offsets[index] - offsets[previousEnd] }}>
          <CodeBlockMemory.Provider value={code.get(id)!}>
            <DeferHistory.Provider value={jump?.id === id || index === last ? "full" : policy}>
              <ThreadPrimitive.Unstable_MessageById messageId={String(id)} components={components} />
            </DeferHistory.Provider>
          </CodeBlockMemory.Provider>
        </div>;
      })}
    </div>
  </RenderMessage.Provider>;
}
