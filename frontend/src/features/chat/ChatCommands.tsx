import { useState } from "react";
import { ArrowUpRight, Search, X } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { answerBody } from "./workbench";
import type { ChatMessage } from "./types";
import { downloadText } from "./result-files";

/** 在当前会话执行命令，或按消息顺序汇总选中的正文。 */
export function ChatCommands({ commands, messages, insert, close }: {
  commands: { label: string; run: () => void }[];
  messages: ChatMessage[];
  insert: (text: string) => void;
  close: () => void;
}) {
  const [batch, setBatch] = useState(false);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<number[]>([]);
  const [error, setError] = useState("");
  const includes = (s: string) => s.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const available = messages.filter(m => m.content.trim() && m.id > 0);
  const selected = available.filter(m => chosen.includes(m.id));
  const text = selected.map(m => (m.role === "user" ? "我" : "团团") + "：\n" + answerBody(m.content)).join("\n\n");
  const options = [{ label: "多选消息 · 引用、复制、导出", run: () => { setQuery(""); setBatch(true); } },
    ...commands.map(c => ({ label: c.label, run: () => { close(); requestAnimationFrame(c.run); } }))].filter(c => includes(c.label));
  const results = batch ? available.filter(m => includes(m.content)) : [];
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent className="chat-commands" backdropClassName="chat-reading-backdrop" onKeyDown={e => {
      if (!["ArrowDown", "ArrowUp"].includes(e.key) || e.nativeEvent.isComposing) return;
      const nodes = [...e.currentTarget.querySelectorAll<HTMLElement>("input,section button")];
      const index = nodes.indexOf(e.target as HTMLElement);
      if (index < 0) return;
      e.preventDefault();
      nodes[(index + nodes.length + (e.key === "ArrowDown" ? 1 : -1)) % nodes.length].focus();
    }}>
      <header><DialogTitle>{batch ? "多选消息" : "快捷命令"}</DialogTitle>
        <button aria-label="关闭命令面板" onClick={close}><X size={16} /></button></header>
      <label><Search size={16} /><input autoFocus aria-label="筛选命令或消息" placeholder={batch ? "搜索已加载的消息" : "搜索操作或标签…"}
        value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => {
          if (!batch && e.key === "Enter" && !e.nativeEvent.isComposing) options[0]?.run();
        }} /></label>
      <section>
        {!batch && options.map((c, i) => <button key={i} onClick={c.run}><span>{c.label}</span><ArrowUpRight size={15} /></button>)}
        {results.map(m => <button key={m.id} aria-pressed={chosen.includes(m.id)} onClick={() =>
          setChosen(chosen.includes(m.id) ? chosen.filter(id => id !== m.id) : [...chosen, m.id])}>
          <small>{m.role === "user" ? "我" : "团团"}</small><span>{m.content.slice(0, 160)}</span>{chosen.includes(m.id) && "✓"}</button>)}
        {!(batch ? results : options).length && <p>没有匹配项</p>}
      </section>
      {batch && <footer><small role="status">{error || "已选 " + selected.length + " 条"}</small>
        <button disabled={!text} onClick={() => downloadText(text, "消息摘录.md")}>导出</button>
        <button disabled={!text} onClick={async () => {
          try { await navigator.clipboard.writeText(text); close(); }
          catch { setError("复制失败"); }
        }}>复制</button>
        <button disabled={!text} onClick={() => { close(); requestAnimationFrame(() => insert("> " + text.replace(/\n/g, "\n> ") + "\n")); }}>引用到输入框</button>
      </footer>}
    </DialogContent>
  </Dialog>;
}
