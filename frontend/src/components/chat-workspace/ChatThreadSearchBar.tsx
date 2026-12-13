import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import "./ChatThreadSearchBar.css";

const CANDIDATE_SELECTOR = ".message .message-content :is(p, h1, h2, h3, h4, h5, h6, li, tr, pre, .message-dialog)";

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

/** 当前会话内的轻量消息查找条，支持命中计数、上下跳转与高亮定位。 */
export function ChatThreadSearchBar({
  open,
  contentRef,
  messageCount,
  onClose
}: {
  open: boolean;
  contentRef: RefObject<HTMLDivElement | null>;
  messageCount: number;
  onClose: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const activeElementRef = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const [rawIndex, setRawIndex] = useState(0);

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

  const matches = useMemo(
    () => (open ? findSearchMatches(contentRef.current, query) : []),
    [open, contentRef, query, messageCount]
  );

  useEffect(() => {
    if (!matches.length || !globalThis.CSS?.highlights) return;
    // 使用浏览器高亮层，避免改写 React 渲染的正文和选区。
    const highlight = new Highlight();
    const needle = query.trim().toLowerCase();
    for (const el of matches) {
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
  }, [matches, query]);

  const activeIndex = matches.length ? Math.min(rawIndex, matches.length - 1) : 0;

  useEffect(() => {
    activeElementRef.current?.classList.remove("is-search-match-active");
    activeElementRef.current = null;
    if (!open || !matches.length) return;
    const target = matches[activeIndex];
    target.classList.add("is-search-match-active");
    activeElementRef.current = target;
    target.scrollIntoView?.({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "center" });
    return () => {
      target.classList.remove("is-search-match-active");
      if (activeElementRef.current === target) activeElementRef.current = null;
    };
  }, [open, matches, activeIndex]);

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
      <button type="button" aria-label="上一处" title="上一处 (Shift+Enter)" disabled={!matches.length} onClick={() => step(-1)}>
        <ChevronUp size={15} aria-hidden="true" />
      </button>
      <button type="button" aria-label="下一处" title="下一处 (Enter)" disabled={!matches.length} onClick={() => step(1)}>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      <button type="button" aria-label="关闭查找" title="关闭 (Esc)" onClick={onClose}>
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
