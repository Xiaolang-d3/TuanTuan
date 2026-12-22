import { useContext, useEffect, useRef, useState } from "react";
import { ArrowUpRight, BookOpen, Command as CommandIcon, CornerDownLeft, FileText, History, Search, Sparkles, X } from "lucide-react";
import { ActionButton } from "../../components/ui/ActionButton";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "../../components/ui/Dialog";
import { useExtensionPreview } from "../extensions/ExtensionPreviewContext";
import { CommandContext, type Command } from "./commandContext";
import "./GlobalSearch.css";

const labels = {
  chat: "对话", image: "图片记录", video: "视频记录", presentation: "PPT",
  project: "项目", image_work: "图片作品", final_work: "PPT 定稿", knowledge: "知识资料",
};
export type SearchHit = { kind: keyof typeof labels; id: string; title: string; updated_at: string; conversation_id: number | null; status: string | null };
type Page = { items: SearchHit[]; has_more: boolean };
type Source = { id: number; title: string; trashed_at?: string };
const limit = 24;

/** 汇总当前对话、工作区操作和可打开的搜索结果。执行操作前先退出弹窗，避免焦点竞争。 */
export function GlobalSearch({ onClose, local }: { onClose: () => void; local?: Command[] }) {
  const app = useContext(CommandContext);
  const catalog = useExtensionPreview();
  const [draft, setDraft] = useState("");
  const [kind, setKind] = useState("");
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [composing, setComposing] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const q = draft.trim();
  const matches = (label: string) => label.toLowerCase().includes(q.toLowerCase());
  const actions = (items: Command[] = []) => !kind || kind === "command" ? items.filter(item => matches(item.label)) : [];
  const commands = actions(app?.commands);
  const here = actions(local);
  const recent = !kind ? actions(app?.recent) : [];
  const useSkills = !kind || kind === "skill";
  const skills = useSkills && !catalog.isPreview && app ? catalog.items.filter(item =>
    item.kind === "skill" && item.enabled && item.user_invocable !== false && matches(item.name)) : [];
  const fetchJson = app?.fetchJson;
  const search = !!fetchJson && !!q && !composing && kind !== "command" && kind !== "skill"
    && ![...commands, ...here].some(c => c.label === q);
  const key = JSON.stringify([q, kind, offset, retry]);
  const [result, setResult] = useState<{ key: string; page?: Page; files?: Source[] }>();
  const current = search && result?.key === key ? result : undefined;
  const wantFiles = kind === "file" || (!kind && !offset);

  useEffect(() => {
    if (useSkills && !catalog.isPreview && !catalog.items.length) void catalog.refresh().catch(() => undefined);
  }, [useSkills, catalog.refresh, catalog.isPreview]);
  useEffect(() => {
    list.current?.scrollTo?.(0, 0);
    if (!search || !fetchJson) return;
    const controller = new AbortController();
    const { signal } = controller;
    // 每次仅提交已完成的输入。文件与创作检索独立失败，保留另一侧可用的结果。
    const timer = window.setTimeout(async () => {
      const params = new URLSearchParams({ q, limit: String(limit), offset: String(offset) });
      if (kind) params.set("kind", kind);
      const [page, files] = await Promise.all([
        kind !== "file" ? fetchJson<Page>("/search?" + params, { signal }).catch(() => undefined) : undefined,
        wantFiles ? fetchJson<Source[]>("/library/sources?q=" + encodeURIComponent(q), { signal }).catch(() => undefined) : undefined
      ]);
      if (!signal.aborted) setResult({ key, page, files });
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [search, fetchJson, key, q, kind, offset, wantFiles]);

  const hits = current?.page?.items ?? [];
  const files = current?.files?.filter(file => !file.trashed_at && !hits.some(hit => hit.kind === "knowledge" && hit.id === String(file.id))) ?? [];
  const failed = current && ((!current.page && kind !== "file") || (wantFiles && !current.files));
  const groups = [
    { name: "当前对话", icon: Sparkles, items: here, hint: "对话" },
    { name: "最近访问", icon: History, items: recent, hint: "继续" },
    { name: "快捷操作", icon: CommandIcon, items: commands, hint: "操作" },
    { name: "技能", icon: BookOpen, hint: "新对话", items: skills.map(item => ({ label: item.name, run: () => app!.onSkill(item.id) })) },
    { name: "搜索结果", icon: Search, hint: "", items: hits.map(hit => ({ label: hit.title, hint: labels[hit.kind], run: () => app!.onOpen(hit) })) },
    { name: "我的文件", icon: FileText, hint: "文件", items: files.map(file => ({ label: file.title, run: () => app!.onFile(file.id) })) }
  ];
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="global-search" backdropClassName="global-search-backdrop" initialFocus={field} onKeyDown={event => {
      if (event.nativeEvent.isComposing || composing || event.target instanceof HTMLSelectElement) return;
      const buttons = [...list.current!.querySelectorAll<HTMLButtonElement>(".command-option")];
      if (event.key === "Enter" && event.target === field.current) {
        event.preventDefault();
        if (q) buttons[0]?.click();
        return;
      }
      if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
      const nodes = [field.current!, ...buttons];
      const index = nodes.indexOf(event.target as HTMLInputElement);
      if (index < 0) return;
      event.preventDefault();
      nodes[(index + nodes.length + (event.key === "ArrowDown" ? 1 : -1)) % nodes.length].focus();
    }}>
      <header>
        <CommandIcon size={17} aria-hidden />
        <DialogTitle>全局搜索</DialogTitle>
        <DialogDescription>命令中心</DialogDescription>
        <DialogClose aria-label="关闭命令面板"><X size={17} /></DialogClose>
      </header>
      <div className="command-field">
        <Search size={18} aria-hidden />
        <input ref={field} aria-label="关键词" value={draft} onChange={event => { setDraft(event.target.value); setOffset(0); }}
          onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
          maxLength={120} placeholder="搜索命令与内容" />
        <select aria-label="搜索类型" value={kind} onChange={event => { setKind(event.target.value); setOffset(0); field.current?.focus(); }}>
          <option value="">全部</option><option value="command">命令</option><option value="file">文件</option><option value="skill">技能</option>
          {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      <div className="command-list" ref={list}>
        {groups.map(({ name, icon: Icon, items, hint }) => items.length > 0 && <section key={name} data-group={name} aria-label={name} className={name === "当前对话" ? "chat-commands" : undefined}>
          <h3>{name}</h3>
          {items.map((item: Command & { hint?: string }, i) => <button className="command-option" key={i} onClick={() => {
            if (items === here) return item.run();
            onClose();
            requestAnimationFrame(item.run);
          }}>
            <Icon size={16} aria-hidden /><span>{item.label}</span><small>{item.hint ?? hint}</small><ArrowUpRight size={15} aria-hidden />
          </button>)}
        </section>)}
        {search && !current && <p role="status">正在搜索…</p>}
        {failed && <p role="alert">部分内容暂时无法搜索。<ActionButton size="sm" onClick={() => setRetry(retry + 1)}>重新搜索</ActionButton></p>}
        {kind === "skill" && catalog.error && <p role="alert">{catalog.error}</p>}
        {!failed && (!search || current) && !groups.some(group => group.items.length) && <p role="status">
          {!q && kind !== "skill" ? "输入关键词开始搜索" : kind === "skill" && catalog.loading ? "正在读取技能…" : "没有找到匹配的内容。"}</p>}
        {current && (offset > 0 || current.page?.has_more) && <nav aria-label="搜索结果分页">
          <ActionButton size="sm" disabled={!offset} onClick={() => setOffset(offset - limit)}>上一页</ActionButton>
          <span>第 {offset / limit + 1} 页</span>
          <ActionButton size="sm" disabled={!current.page?.has_more} onClick={() => setOffset(offset + limit)}>下一页</ActionButton>
        </nav>}
      </div>
      <footer><kbd>↑</kbd><kbd>↓</kbd>选择 <kbd><CornerDownLeft size={12} /></kbd>执行 <kbd>Esc</kbd>关闭 <span>Ctrl / ⌘ K</span></footer>
    </DialogContent>
  </Dialog>;
}
