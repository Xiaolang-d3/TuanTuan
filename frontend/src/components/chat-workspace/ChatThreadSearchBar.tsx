import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString } from "mdast-util-to-string";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ChatMessage } from "../../features/chat/types";
import type { useConversationScroll } from "../../features/chat/useConversationScroll";
import { useKeyboardHints } from "../../hooks/useKeyboardHints";
import "./ChatThreadSearchBar.css";

const CANDIDATE_SELECTOR = ".message-content :is(p, h1, h2, h3, h4, h5, h6, li, tr, pre, .message-dialog)";

function findSearchMatches(contentRoot: HTMLElement | null, query: string): HTMLElement[] {
  const needle = query.trim().toLowerCase();
  if (!contentRoot || !needle) return [];
  const candidates = Array.from(contentRoot.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR))
    .filter((el) => (el.textContent ?? "").toLowerCase().includes(needle));
  const candidateSet = new Set(candidates);
  // 只保留最内层命中，沿祖先链去重，避免长对话逐对比较。
  for (const node of candidates) {
    for (let parent = node.parentElement; parent && parent !== contentRoot; parent = parent.parentElement) candidateSet.delete(parent);
  }
  return [...candidateSet];
}

// 屏外消息没有 DOM。普通段落直接分段，列表、代码与行内格式按渲染后的可搜索块取文本。
function searchBlocks(message: ChatMessage) {
  const text = message.content;
  if (message.role === "user") return [text.toLowerCase()];
  if (!/[*_`~\[]|^ {0,3}(?:[-+]|\d+[.)])\s/m.test(text)) return text.toLowerCase().split(/\n\s*\n/);
  const blocks: string[] = [];
  function visit(node: Nodes) {
    if (node.type === "paragraph" || node.type === "heading" || node.type === "code") {
      blocks.push(toString(node).toLowerCase());
      return;
    }
    if ("children" in node) node.children.forEach(visit);
  }
  visit(fromMarkdown(text));
  return blocks;
}

/** 当前会话内的轻量消息查找条，支持命中计数、上下跳转与高亮定位。 */
export function ChatThreadSearchBar({
  open,
  contentRef,
  messageCount,
  messages,
  hiddenCount = 0,
  onLoadAll,
  reveal,
  onClose
}: {
  open: boolean;
  contentRef: RefObject<HTMLDivElement | null>;
  messageCount: number;
  messages?: ChatMessage[];
  hiddenCount?: number;
  onLoadAll?: () => Promise<unknown> | void;
  reveal?: ReturnType<typeof useConversationScroll>["reveal"];
  onClose: () => void;
}) {
  const keyboardHints = useKeyboardHints();
  const inputRef = useRef<HTMLInputElement>(null);
  const activeElementRef = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const [rawIndex, setRawIndex] = useState(0);
  const [loadingAll, setLoadingAll] = useState(false);

  useEffect(() => {
    if (!open) {
      activeElementRef.current?.classList.remove("is-search-match-active");
      activeElementRef.current = null;
      return;
    }
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const needle = query.trim().toLowerCase();
  const [generation, refresh] = useState(0);
  useEffect(() => {
    if (!open || !needle || !messages) return;
    const observer = new MutationObserver(() => refresh(n => n + 1));
    observer.observe(contentRef.current!, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [open, needle, messages, contentRef]);
  const visible = useMemo(() => open ? findSearchMatches(contentRef.current, needle) : [],
    [open, needle, contentRef, messageCount, generation]);
  const searching = open && !!needle;
  const blocks = useMemo(() => searching && messages ? messages.map(searchBlocks) : [], [searching, messages]);
  const indexed = useMemo(() => blocks.flatMap((parts, i) => parts.filter(text => text.includes(needle))
    .map((_, index) => ({ id: messages![i].id, index }))), [blocks, messages, needle]);
  const matches = messages ? indexed : visible;

  useEffect(() => {
    if (!matches.length || !globalThis.CSS?.highlights) return;
    // 使用浏览器高亮层，避免改写 React 渲染的正文和选区。
    const highlight = new Highlight();
    const needle = query.trim().toLowerCase();
    for (const el of visible) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent!.toLowerCase();
        for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) {
          if (i + needle.length > node.textContent!.length) break;
          const range = new Range();
          range.setStart(node, i);
          range.setEnd(node, i + needle.length);
          highlight.add(range);
        }
      }
    }
    CSS.highlights.set("tuantuan-search", highlight);
    return () => { CSS.highlights.delete("tuantuan-search"); };
  }, [matches, query, visible]);

  const activeIndex = matches.length ? Math.min(rawIndex, matches.length - 1) : 0;
  const match = matches[activeIndex];
  const element = match instanceof HTMLElement ? match : undefined;
  const id = match instanceof HTMLElement ? undefined : match?.id;
  const index = match instanceof HTMLElement ? undefined : match?.index;

  useEffect(() => {
    activeElementRef.current?.classList.remove("is-search-match-active");
    activeElementRef.current = null;
    if (!open || !needle) return;
    function highlight(target: HTMLElement) {
      target.classList.add("is-search-match-active");
      activeElementRef.current = target;
      target.scrollIntoView?.({ behavior: id !== undefined || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "center" });
    }
    if (id !== undefined) reveal!(id, row => highlight(findSearchMatches(row, needle)[index!] ?? row));
    if (element) highlight(element);
    return () => activeElementRef.current?.classList.remove("is-search-match-active");
  }, [open, id, index, element, needle, reveal]);

  if (!open) return null;

  function step(delta: number) {
    if (!matches.length) return;
    setRawIndex((activeIndex + delta + matches.length) % matches.length);
  }

  const counterText = query.trim()
    ? `${matches.length ? activeIndex + 1 : 0} / ${matches.length}`
    : "0 / 0";

  return (
    <div className="chat-thread-search" role="search" aria-label="会话内查找">
      <Search size={14} className="chat-thread-search-icon" aria-hidden="true" />
      <input
        ref={inputRef}
        type="search"
        value={query}
        aria-label="在当前对话中查找"
        placeholder="查找本对话内容…"
        onChange={(event) => {
          setQuery(event.target.value);
          setRawIndex(0);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }
        }}
      />
      <span className="chat-thread-search-count" aria-live="polite">{counterText}</span>
      {hiddenCount > 0 && onLoadAll ? (
        <button
          type="button"
          className="chat-thread-search-load-all"
          aria-label="加载全部历史以搜索完整对话"
          disabled={loadingAll}
          onClick={() => {
            setLoadingAll(true);
            void Promise.resolve(onLoadAll()).finally(() => setLoadingAll(false));
          }}
        >
          {loadingAll ? "加载中…" : `加载全部 (+${hiddenCount})`}
        </button>
      ) : null}
      <button type="button" aria-label="上一处" title={keyboardHints ? "上一处 (Shift+Enter)" : undefined} disabled={!matches.length} onClick={() => step(-1)}>
        <ChevronUp size={15} aria-hidden="true" />
      </button>
      <button type="button" aria-label="下一处" title={keyboardHints ? "下一处 (Enter)" : undefined} disabled={!matches.length} onClick={() => step(1)}>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      <button type="button" aria-label="关闭查找" title={keyboardHints ? "关闭 (Esc)" : undefined} onClick={onClose}>
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
