import { useMemo, useState, type RefObject } from "react";
import { X } from "lucide-react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString } from "mdast-util-to-string";

/** 从 Markdown 标题生成目录，按位置跳转，避免同名标题和代码块混淆。 */
export function DocumentOutline({ text, content, onClose }: {
  text: string; content: RefObject<HTMLDivElement | null>; onClose: () => void;
}) {
  const headings = useMemo(() => fromMarkdown(text).children.filter(node => node.type === "heading"), [text]);
  const [active, setActive] = useState(0);
  const base = Math.min(...headings.map(node => node.depth));
  function jump(index: number) {
    setActive(index);
    const area = content.current!;
    const source = area.querySelector("textarea");
    if (source) {
      const start = headings[index].position!.start.offset!;
      source.focus();
      source.setSelectionRange(start, start);
      // 采用同宽、同字体的测量层计算软换行，不改动文本或撤销栈。
      const measure = document.createElement("div");
      const css = getComputedStyle(source);
      Object.assign(measure.style, {
        position: "absolute", visibility: "hidden", pointerEvents: "none", whiteSpace: "pre-wrap", overflowWrap: "break-word",
        font: css.font, lineHeight: css.lineHeight, width: source.clientWidth + "px", padding: css.padding, boxSizing: "border-box"
      });
      measure.textContent = text.slice(0, start) + " ";
      area.appendChild(measure);
      source.scrollTop = measure.clientHeight - 110;
      measure.remove();
    }
    if (!source) {
      const target = area.querySelectorAll<HTMLElement>(":is(.message-markdown,.rich-page) > :is(h1,h2,h3,h4,h5,h6)")[index];
      target?.scrollIntoView({ block: "start", inline: "nearest" });
    }
    if (area.parentElement!.clientWidth < 680) onClose();
  }
  return <nav aria-label="章节导航" className="desk-outline">
    <header>文档大纲<button type="button" aria-label="收起大纲" onClick={onClose}><X size={14} /></button></header>
    {!headings.length && <p>添加标题后，章节会出现在这里。</p>}
    {headings.map((node, i) => <button key={i} type="button" aria-current={active === i ? "location" : undefined} title={toString(node)} onClick={() => jump(i)}
      style={{ paddingLeft: 10 + (node.depth - base) * 12 }}>{toString(node) || "未命名章节"}</button>)}
  </nav>;
}
