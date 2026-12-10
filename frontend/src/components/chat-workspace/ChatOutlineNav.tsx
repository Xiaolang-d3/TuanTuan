import { useEffect, useRef, useState, type RefObject } from "react";
import "./ChatOutlineNav.css";

type OutlineEntry = {
  id: string;
  label: string;
  level: "h1" | "h2" | "h3" | "block";
  element: HTMLElement;
};

const OUTLINE_SELECTOR = [
  "h1",
  "h2",
  "h3",
  '[data-testid="chat-chart"] .chat-chart-heading strong',
  '[data-testid="chat-cards"] .chat-cards-header strong',
  '[data-testid="chat-timeline"] .chat-timeline-header strong',
  '[data-testid="mermaid-diagram"] .chat-mermaid-badge'
].join(", ");

const MIN_OUTLINE_HEIGHT = 720;
const MIN_OUTLINE_ENTRIES = 3;

function collectOutlineEntries(contentRoot: HTMLElement | null): OutlineEntry[] {
  if (!contentRoot) return [];
  const markdowns = contentRoot.querySelectorAll<HTMLElement>(".message.assistant .message-markdown");
  const targetMarkdown = markdowns[markdowns.length - 1];
  if (!targetMarkdown) return [];
  const messageRoot = targetMarkdown.closest<HTMLElement>(".message.assistant") ?? targetMarkdown;
  const height = Math.max(messageRoot.scrollHeight, targetMarkdown.scrollHeight);
  if (height < MIN_OUTLINE_HEIGHT) return [];

  const nodes = Array.from(targetMarkdown.querySelectorAll<HTMLElement>(OUTLINE_SELECTOR));
  const entries: OutlineEntry[] = [];
  for (let index = 0; index < nodes.length; index++) {
    const el = nodes[index];
    const label = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!label) continue;
    if (entries.length > 0 && entries[entries.length - 1].label === label) continue;
    const tag = el.tagName.toLowerCase();
    const level: OutlineEntry["level"] = tag === "h1" || tag === "h2" || tag === "h3" ? tag : "block";
    entries.push({ id: `outline-${index}`, label, level, element: el });
  }
  return entries.length >= MIN_OUTLINE_ENTRIES ? entries : [];
}

/**
 * 为长回答在宽屏右侧提供极简悬浮锚点目录，点击平滑跳转定位（窄屏与抽屉打开时自动隐藏）。
 */
export function ChatOutlineNav({
  viewportRef,
  contentRef,
  messageCount,
  busy,
  hidden = false
}: {
  viewportRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  messageCount: number;
  busy: boolean;
  hidden?: boolean;
}) {
  const [entries, setEntries] = useState<OutlineEntry[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (busy || hidden || messageCount === 0) {
      setEntries([]);
      return;
    }

    const syncOutline = () => {
      const next = collectOutlineEntries(contentRef.current);
      setEntries((prev) => {
        if (prev.length === next.length && prev.every((item, idx) => item.label === next[idx].label && item.element === next[idx].element)) {
          return prev;
        }
        return next;
      });
    };

    syncOutline();
    const root = contentRef.current;
    if (!root || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        syncOutline();
      });
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [busy, contentRef, hidden, messageCount]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !entries.length) return;

    function updateActive() {
      if (!viewport) return;
      const topThreshold = viewport.getBoundingClientRect().top + 120;
      let nextIndex = 0;
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].element.getBoundingClientRect().top <= topThreshold) {
          nextIndex = i;
        }
      }
      setActiveIndex(nextIndex);
    }

    updateActive();
    viewport.addEventListener("scroll", updateActive, { passive: true });
    return () => viewport.removeEventListener("scroll", updateActive);
  }, [entries, viewportRef]);

  if (hidden || busy || !entries.length) return null;

  return (
    <nav className="chat-outline-nav" aria-label="回答大纲">
      <div className="chat-outline-rail" aria-hidden="true">
        {entries.map((entry, index) => (
          <span
            key={entry.id}
            className={`chat-outline-tick is-${entry.level}${index === activeIndex ? " is-active" : ""}`}
          />
        ))}
      </div>
      <div className="chat-outline-panel">
        <div className="chat-outline-title">本条大纲</div>
        <ol className="chat-outline-list">
          {entries.map((entry, index) => {
            const active = index === activeIndex;
            return (
              <li key={entry.id}>
                <button
                  type="button"
                  className={`chat-outline-item is-${entry.level}${active ? " is-active" : ""}`}
                  aria-current={active ? "location" : undefined}
                  title={entry.label}
                  onClick={() => {
                    setActiveIndex(index);
                    entry.element.scrollIntoView({ behavior: "smooth", block: "start" });
                  }}
                >
                  {entry.label}
                </button>
              </li>
            );
          })}
        </ol>
      </div>
    </nav>
  );
}
