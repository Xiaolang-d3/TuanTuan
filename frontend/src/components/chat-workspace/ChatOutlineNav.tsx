import { createPortal } from "react-dom";
import { useContext, useEffect, useRef, useState, type RefObject } from "react";
import { ReadingScope } from "../../features/chat/MessagePresentation";
import { readIdList } from "../../features/chat/localChatPreferences";
import { writeStorageItem } from "../../storage";
import { Undo2, ChevronUp, ChevronDown, List, Star, X } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "../ui/Dialog";
import "./ChatOutlineNav.css";

type OutlineEntry = {
  id: string;
  label: string;
  level: "turn" | "h1" | "h2" | "h3" | "block";
  element: HTMLElement;
  date?: string;
  stage?: string;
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

function collectTurns(root: HTMLElement | null): OutlineEntry[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(".message.user")).map((element, index) => {
    const question = element.querySelector(".message-dialog")?.textContent?.trim().slice(0, 100) || "上传资料";
    const kind = element.nextElementSibling?.getAttribute("data-turn-kind") || element.dataset.turnKind;
    const date = element.dataset.turnDate;
    const stage = element.nextElementSibling?.getAttribute("data-stage");
    return {
      element, id: "turn-" + (element.dataset.messageId || index), level: "turn",
      date: date ? new Date(date).toLocaleDateString("zh-CN") : "历史对话",
      stage: kind || (stage === "web_search" ? "联网检索" : stage === "library_search" ? "资料检索"
        : stage === "content_creation" ? "内容创作" : "对话"),
      label: (kind ? kind + " · " : "") + question
    };
  });
}

/** 共用滚动区域定位历史提问和最新回答章节，窄屏通过抽屉选择。 */
export function ChatOutlineNav({
  viewportRef,
  contentRef,
  messageCount,
  busy,
  onLoadMore,
  hidden = false
}: {
  viewportRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  messageCount: number;
  busy: boolean;
  hidden?: boolean;
  onLoadMore?: () => void;
}) {
  const storage = "tuantuan-turn-stars:" + useContext(ReadingScope);
  const [stars, setStars] = useState(() => readIdList(storage));
  const [group, setGroup] = useState("date");
  const [returnTop, setReturnTop] = useState<number>();
  const [preview, setPreview] = useState("");
  const [outline, setOutline] = useState<OutlineEntry[]>([]);
  const [turns, setTurns] = useState<OutlineEntry[]>([]);
  const [showOutline, setShowOutline] = useState(false);
  const [open, setOpen] = useState(false);
  const hasHistory = turns.length > 1 || Boolean(onLoadMore);
  const showingOutline = outline.length > 0 && (showOutline || !hasHistory);
  const entries = showingOutline ? outline : turns;
  const [activeIndex, setActiveIndex] = useState(0);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (busy || hidden || messageCount === 0) {
      setReturnTop(undefined);
      setOutline([]);
      setTurns([]);
      setOpen(false);
      return;
    }

    const syncOutline = () => {
      const next = collectOutlineEntries(contentRef.current);
      setTurns(collectTurns(contentRef.current));
      setOutline((prev) => {
        if (prev.length === next.length && prev.every((item, idx) => item.label === next[idx].label && item.element === next[idx].element)) {
          return prev;
        }
        return next;
      });
    };

    syncOutline();
    const root = contentRef.current;
    if (!root || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(records => {
      // 屏外历史回答首次排版和高亮代码不会改变提问列表与最后一条回答的大纲。
      if (records.every(record => record.target instanceof Element && record.target.closest(".message.assistant:not(.is-latest) .message-markdown"))) return;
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
      // 节点按正文顺序排列，二分查找当前位置，长对话无需逐项读取布局。
      let low = 0;
      let high = entries.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (entries[mid].element.getBoundingClientRect().top <= topThreshold) {
          low = mid + 1;
          continue;
        }
        high = mid;
      }
      // 最后一轮较短时，滚到底部也无法让提问对齐视口顶部。
      const bottom = viewport.scrollHeight > viewport.clientHeight && viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 2;
      setActiveIndex(bottom ? entries.length - 1 : Math.max(0, low - 1));
    }

    updateActive();
    viewport.addEventListener("scroll", updateActive, { passive: true });
    return () => viewport.removeEventListener("scroll", updateActive);
  }, [entries, viewportRef]);

  if (hidden || busy || (!hasHistory && !outline.length)) return null;

  const toolbar = viewportRef.current?.closest(".chat-workspace.is-page")?.querySelector(".chat-session-tools");
  const label = (entry: OutlineEntry) => group === "date" ? entry.date : entry.stage;
  const selected = group === "star" && !showingOutline
    ? entries.filter(entry => stars.includes(Number(entry.element.dataset.messageId))) : entries;
  const behavior = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
  function jump(index: number) {
    setReturnTop(viewportRef.current?.scrollTop);
    setOpen(false);
    setPreview("");
    setActiveIndex(index);
    const target = entries[index].element;
    // 桌面导航失焦后随鼠标移出收起，键盘用户也能从目标消息继续阅读。
    if (!open) target.closest<HTMLElement>(".message")?.focus({ preventScroll: true });
    target.scrollIntoView({ behavior, block: "start" });
  }

  const panel = (
    <>
      <div className="chat-outline-title">
        {hasHistory && <button type="button" aria-pressed={!showingOutline} onClick={() => setShowOutline(false)}>对话历程</button>}
        {outline.length > 0 && <button type="button" aria-pressed={showingOutline} onClick={() => setShowOutline(true)}>本条大纲</button>}
      </div>
      {!showingOutline && <div className="turn-filters">
        <select aria-label="对话历程分组" value={group} onChange={event => setGroup(event.target.value)}>
          <option value="date">按日期</option><option value="stage">按任务阶段</option><option value="star">仅收藏</option>
        </select>
        <button type="button" aria-label="上一轮" disabled={activeIndex <= 0} onClick={() => jump(activeIndex - 1)}><ChevronUp size={16} /></button>
        <button type="button" aria-label="下一轮" disabled={activeIndex >= entries.length - 1} onClick={() => jump(activeIndex + 1)}><ChevronDown size={16} /></button>
      </div>}
      {!selected.length && group === "star" && <p>暂无已收藏的提问</p>}
      {!showingOutline && onLoadMore && <button className="chat-outline-item" type="button" onClick={onLoadMore}>加载更早的提问</button>}
      <ol className="chat-outline-list">
        {selected.map((entry, position) => {
          const index = selected === entries ? position : entries.indexOf(entry);
          const active = index === activeIndex;
          const id = Number(entry.element.dataset.messageId);
          const starred = stars.includes(id);
          return (
            <li key={entry.id}>
              {!showingOutline && group !== "star" && (!position || label(selected[position - 1]) !== label(entry)) &&
                <div className="turn-group">{label(entry)}</div>}
              <div className="turn-line">
              <button
                type="button"
                className={`chat-outline-item is-${entry.level}${active ? " is-active" : ""}`}
                aria-current={active ? "location" : undefined}
                onMouseEnter={() => { if (preview) setPreview(entry.label); }}
                title={entry.label}
                onClick={() => jump(index)}
              >
                {entry.label}
              </button>
              {!showingOutline && id > 0 && <button type="button" className="turn-star"
                aria-label={(starred ? "取消收藏：" : "收藏：") + entry.label} aria-pressed={starred}
                onClick={() => {
                  const next = starred ? stars.filter(item => item !== id) : [...stars, id];
                  setStars(next);
                  writeStorageItem(storage, JSON.stringify(next));
                }}><Star size={14} fill={starred ? "currentColor" : "none"} /></button>}
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );

  return (
    <>
    {returnTop !== undefined && <div className="turn-return">
      <button type="button" onClick={() => {
        viewportRef.current?.scrollTo({ top: returnTop, behavior });
        setReturnTop(undefined);
      }}><Undo2 size={15} />回到原处</button>
      <button type="button" aria-label="关闭返回提示" onClick={() => setReturnTop(undefined)}><X size={14} /></button>
    </div>}
    <nav className="chat-outline-nav" onMouseLeave={() => setPreview("")} aria-label={hasHistory ? "对话导航" : "回答大纲"}>
      <div className="chat-outline-rail" aria-hidden="true">
        {entries.map((entry, index) => (
          <span
            key={entry.id}
            onMouseEnter={() => setPreview(entry.label)}
            onClick={() => jump(index)}
            className={`chat-outline-tick is-${entry.level}${index === activeIndex ? " is-active" : ""}`}
          />
        ))}
      </div>
      <div className="chat-outline-panel">
        {preview && <div className="turn-preview">{preview}</div>}
        {panel}
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        {toolbar ? createPortal(
          <DialogTrigger className="turn-list-trigger chat-session-tool" aria-label="打开对话导航"><List size={17} /></DialogTrigger>, toolbar
        ) : <DialogTrigger className="chat-history-toggle" aria-label="打开对话导航"><List size={17} /></DialogTrigger>}
        <DialogContent className="chat-history-sheet" backdropClassName="chat-reading-backdrop">
          <header>
            <DialogTitle>对话导航</DialogTitle>
            <DialogClose aria-label="关闭对话导航"><X size={18} /></DialogClose>
          </header>
          {panel}
        </DialogContent>
      </Dialog>
    </nav>
    </>
  );
}
