import { Check, Copy, MessageSquareQuote } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type SelectionAnchorRect = {
  left: number;
  top: number;
  bottom: number;
  width: number;
};

/** 渲染贴合文字选区的浮动操作条，提供「追问这段」与「复制选中」。 */
export function SelectionQuoteToolbar({
  text,
  rect,
  onAsk, onSave, onBranch,
  onClose
}: {
  text: string;
  rect: SelectionAnchorRect;
  onAsk: (text: string, action?: string) => void;
  onSave?: (text: string) => Promise<void>;
  onBranch?: (text: string) => Promise<void>;
  onClose: () => void;
}) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");

  useEffect(() => {
    setCopyState("idle");
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [text]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    function onPointerDown(event: PointerEvent) {
      const target = event.target instanceof Node ? event.target : null;
      if (target && toolbarRef.current?.contains(target)) return;
      onClose();
    }
    function onScroll() {
      onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose]);

  async function handleCopy() {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopyState("copied");
      timerRef.current = setTimeout(() => {
        onClose();
      }, 900);
    } catch {
      setCopyState("error");
    }
  }

  const horizontalMargin = Math.min(window.innerWidth / 2, onSave ? 305 : 220);
  const maxLeft = Math.max(horizontalMargin, window.innerWidth - horizontalMargin);
  const left = Math.min(Math.max(rect.left + rect.width / 2, horizontalMargin), maxLeft);
  const placement = rect.top < (window.innerWidth <= 640 ? 104 : 56) ? "below" : "above";
  const top = placement === "above" ? rect.top - 10 : rect.bottom + 10;

  return createPortal(
    <div
      ref={toolbarRef}
      className="message-selection-toolbar"
      data-placement={placement}
      role="toolbar"
      aria-label="选中文本操作"
      style={{ left: `${left}px`, top: `${top}px` }}
    >
      <button
        type="button"
        className="message-selection-action is-primary"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onAsk(text)}
      >
        <MessageSquareQuote size={14} aria-hidden="true" />
        <span>追问这段</span>
      </button>
      {["解释", "翻译", "改写", "补充"].map(action => <button key={action} type="button" className="message-selection-action"
        onMouseDown={event => event.preventDefault()} onClick={() => onAsk(text, action)}>{action}</button>)}
      {onSave && <button type="button" className="message-selection-action" onClick={() => { void onSave(text); onClose(); }}>存入文件</button>}
      {onBranch && <button type="button" className="message-selection-action" onClick={() => { void onBranch(text); onClose(); }}>分支</button>}
      <span className="message-selection-divider" aria-hidden="true" />
      <button
        type="button"
        className="message-selection-action"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void handleCopy()}
      >
        {copyState === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        <span>{copyState === "copied" ? "已复制" : copyState === "error" ? "复制失败" : "复制选中"}</span>
      </button>
    </div>,
    document.body
  );
}
