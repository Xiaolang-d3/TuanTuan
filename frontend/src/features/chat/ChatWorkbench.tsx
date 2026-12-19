import { PageMemory, usePageState } from "../../app/pageMemory";
import { useKeyboardHints } from "../../hooks/useKeyboardHints";
import { useContext, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChangeReview } from "./ChangeReview";
import { compareBlocks, mergeChanges, type Change } from "./editChanges";
import { Pin, Search, Undo2, Redo2, ListTree, ArrowUp, Check, ChevronLeft, ChevronRight, Copy, Download, FileCode2, FileText, History, Image as ImageIcon, Maximize2, Minimize2, PanelRightClose, Plus, Presentation, Save, Sparkles, Table2, X } from "lucide-react";
import { Tabs, TabsList, TabsTrigger } from "../../components/ui/tabs";
import { readStorageItem, writeStorageItem } from "../../storage";
import { PresentationPageImage } from "../extensions/PresentationPageImage";
import { CodeProject, type Studio } from "./CodeProject";
import { StudioDivider } from "./StudioDivider";
import { CodePreview } from "./CodePreview";
import { MarkdownContent } from "./ChatMarkdown";
import { ImageEditor } from "./ImageEditor";
import { tableRowsToCsv } from "./MarkdownTable";
import { downloadText, downloadBlob } from "./result-files";
import type { ChatWorkspaceProps } from "./types";
import { answerBody, checkpoint, documentItem, fingerprint, loadDraft, type WorkItem } from "./workbench";
import { DocumentOutline } from "./DocumentOutline";
import "./workbench.css";

const CodeEditor = lazy(() => import("./CodeEditor"));
const RichDocument = lazy(() => import("./RichDocument"));

type DeskProps = {
  onCommands?: () => void;
  item: WorkItem;
  items: WorkItem[];
  onDismiss: (id: string) => void;
  scope: string;
  visible: boolean;
  services: Pick<ChatWorkspaceProps, "messages" | "revisions" | "chatBusy" | "onSend" | "onLoadAttachment" | "onEditGeneratedImage">;
  onOpen: (item: WorkItem) => void;
  onClose: () => void;
  insert: (text: string) => void;
};

const icons = { document: FileText, code: FileCode2, table: Table2, image: ImageIcon, slides: Presentation };
const widthKey = "tuantuan:workbench-width";

/** 在当前对话旁打开独立副本，窄屏与全屏模式下将焦点限制在可见区域。 */
export function ChatWorkbench({ onCommands, item, items, onDismiss, scope, visible, services, onOpen, onClose, insert }: DeskProps) {
  const keyboardHints = useKeyboardHints();
  const [order, setOrder] = usePageState<string[]>("desk.order." + scope, []);
  const [pinned, setPinned] = usePageState<string[]>("desk.pinned." + scope, []);
  const rank = (id: string) => order.includes(id) ? order.indexOf(id) : order.length;
  const tabs = [...items].sort((a, b) => Number(pinned.includes(b.id)) - Number(pinned.includes(a.id)) || rank(a.id) - rank(b.id));
  function move(id: string, index: number) {
    if (!tabs[index] || pinned.includes(id) !== pinned.includes(tabs[index].id)) return;
    const ids = tabs.map(t => t.id).filter(key => key !== id);
    ids.splice(index, 0, id);
    setOrder(ids);
  }
  const panel = useRef<HTMLElement>(null);
  const dragRight = useRef(0);
  const [full, setFull] = useState(false);
  const [width, setWidth] = usePageState("desk.width." + scope, Number(readStorageItem(widthKey)) || 48);
  const [space, setSpace] = useState(0);
  const min = Math.ceil(36000 / space);
  const max = Math.floor(100 - 42000 / space);
  const compact = space < 820;
  const overlay = compact || full;
  const clamp = (value: number) => Math.min(max, Math.max(min, value));
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (visible) strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [visible, item.id]);
  const [list, setList] = useState(false);
  const answers = services.revisions?.messages ?? services.messages;

  useLayoutEffect(() => {
    if (!visible) return;
    const parent = panel.current!.parentElement!;
    const observer = new ResizeObserver(() => setSpace(parent.clientWidth));
    observer.observe(parent);
    setSpace(parent.clientWidth);
    panel.current!.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      parent.querySelector<HTMLButtonElement>(".desk-toggle")?.focus({ preventScroll: true });
    };
  }, [visible]);

  function resize(next: number) {
    setWidth(clamp(next));
    writeStorageItem(widthKey, String(clamp(next)));
  }

  function quote(text: string) {
    if (overlay) { setFull(false); onClose(); }
    requestAnimationFrame(() => insert(text));
  }

  return <aside ref={panel} tabIndex={-1} aria-label="对话工作台" className="desk" hidden={!visible}
    data-overlay={overlay} style={{ flexBasis: overlay ? "100%" : clamp(width) + "%" }}
    onKeyDown={e => {
      if (e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing) return;
      e.stopPropagation();
      if (list) return setList(false);
      if (full) return setFull(false);
      onClose();
    }}>
    {!overlay && <div className="desk-divider" role="separator" aria-label="调整分屏宽度" aria-orientation="vertical"
      tabIndex={0} aria-valuemin={min} aria-valuemax={max} aria-valuenow={clamp(width)}
      onDoubleClick={() => resize(48)}
      onPointerDown={e => {
        e.preventDefault();
        dragRight.current = panel.current!.getBoundingClientRect().right;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        setWidth(clamp(Math.round((dragRight.current - e.clientX) * 100 / space)));
      }}
      onPointerUp={e => resize(Math.round((dragRight.current - e.clientX) * 100 / space))}
      onKeyDown={e => {
        const value = { ArrowLeft: clamp(width) + 3, ArrowRight: clamp(width) - 3, Home: min, End: max }[e.key];
        if (value === undefined) return;
        e.preventDefault();
        resize(value);
      }} />}
    <header className="desk-head">
      <Tabs className="desk-tabs" value={item.id} onValueChange={id => {
        const tab = items.find(entry => entry.id === id);
        if (tab) onOpen(tab);
      }}>
        <TabsList ref={strip} aria-label="打开的内容" activateOnFocus>
          {tabs.map((tab, index) => {
            const Icon = icons[tab.kind];
            return <div className="desk-tab" key={tab.id} draggable
              onDragStart={e => e.dataTransfer.setData("application/x-desk-tab", tab.id)}
              onDragOver={e => { if (e.dataTransfer.types.includes("application/x-desk-tab")) e.preventDefault(); }}
              onDrop={e => {
                const id = e.dataTransfer.getData("application/x-desk-tab");
                if (!items.some(t => t.id === id)) return;
                e.preventDefault();
                move(id, index);
              }}>
              <TabsTrigger value={tab.id} title={tab.title} onKeyDown={event => {
                if (event.altKey && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
                  event.preventDefault();
                  event.stopPropagation();
                  move(tab.id, index + (event.key === "ArrowLeft" ? -1 : 1));
                  return;
                }
                if (event.key !== "Delete" || pinned.includes(tab.id)) return;
                event.preventDefault();
                onDismiss(tab.id);
                requestAnimationFrame(() => strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
              }}><Icon /><span>{tab.title}</span></TabsTrigger>
              <button type="button" className="desk-pin" aria-pressed={pinned.includes(tab.id)} aria-label={"固定标签 " + tab.title}
                title={pinned.includes(tab.id) ? "取消固定" : "固定标签 · Alt + 方向键排序"}
                onClick={() => setPinned(pinned.includes(tab.id) ? pinned.filter(id => id !== tab.id) : [...pinned, tab.id])}><Pin /></button>
              {!pinned.includes(tab.id) && <button type="button" title="关闭标签" aria-label={"关闭标签 " + tab.title} onClick={() => onDismiss(tab.id)}><X /></button>}
            </div>;
          })}
        </TabsList>
      </Tabs>
      {overlay && onCommands && <button type="button" title={keyboardHints ? "全局搜索 · Ctrl / ⌘ K" : "全局搜索"} aria-label="全局搜索" onClick={onCommands}><Search aria-hidden="true" /></button>}
      <button type="button" aria-label="打开内容" title="打开笔记或回答" aria-expanded={list} onClick={() => setList(!list)}><Plus /></button>
      {!compact && <button type="button" aria-label={full ? "恢复分屏" : "全屏工作台"} title={full ? "恢复分屏" : "全屏工作台"} onClick={() => setFull(!full)}>
        {full ? <Minimize2 /> : <Maximize2 />}</button>}
      <button type="button" aria-label="返回对话" title="返回对话" onClick={() => { setFull(false); onClose(); }}><PanelRightClose />{compact && "对话"}</button>
    </header>
    {list && <nav className="desk-list" aria-label="工作台内容">
      <button type="button" onClick={() => { setList(false); onOpen(documentItem(0, "")); }}><FileText />对话笔记</button>
      {answers.filter(m => m.role === "assistant" && m.content.trim()).reverse().map(m => <button type="button" key={m.id} onClick={() => { setList(false); onOpen(documentItem(m.id, m.content)); }}>
        <ChevronRight />{documentItem(m.id, m.content).title}</button>)}
    </nav>}
    {items.map(tab => <div key={tab.id} className="desk-pane" hidden={tab.id !== item.id}>
      {tab.kind === "slides" ? <Slides item={tab} insert={quote} /> :
        tab.kind === "image" ? <Picture item={tab} services={services} /> :
          tab.kind === "code" ? <CodeProject title={tab.title} original={tab.text} visible={visible && tab.id === item.id}
            storageKey={"tuantuan:workbench:" + scope + ":" + tab.id + ":" + fingerprint(tab.text)}>
            {studio => <Editor studio={studio} services={services} insert={quote}
              item={{ ...tab, title: studio.file.name, language: studio.file.name.split(".").pop()?.toLowerCase(), text: studio.file.id ? "" : tab.text }}
              storageKey={"tuantuan:workbench:" + scope + ":" + tab.id + ":" + fingerprint(tab.text) + studio.file.id} />}
          </CodeProject> :
          <Editor item={tab} services={services} insert={quote} storageKey={"tuantuan:workbench:" + scope + ":" + tab.id + ":" + fingerprint(tab.text)} />}
    </div>)}
  </aside>;
}

type TextItem = Extract<WorkItem, { text: string }>;

type Proposal = {
  before: string; text: string; prefix: string; suffix: string;
  parts: Change[]; choices: number[];
};
type ReviewStep = { text: string; candidate?: Proposal };

function Editor({ item, services, storageKey, insert, studio }: Pick<DeskProps, "services" | "insert"> & { item: TextItem; storageKey: string; studio?: Studio }) {
  const [draft, setDraft] = useState(() => loadDraft(storageKey, item.text));
  const [saved, setSaved] = useState(true);
  const [localMode, setLocalMode] = usePageState("desk.mode." + storageKey, "edit");
  const mode = studio?.mode ?? localMode;
  const setMode = studio?.setMode ?? setLocalMode;
  useLayoutEffect(() => {
    if (studio && studio.file.text !== draft.text) studio.update(draft.text);
  }, [draft.text]);
  const preview = mode === "preview";
  const [revision, setRevision] = useState(0);
  const [outline, setOutline] = usePageState("desk.outline." + storageKey, false);
  const content = useRef<HTMLDivElement>(null);
  const [history, setHistory] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<{ prompt: string; before: string; last: number; start: number; end: number }>();
  const [candidate, setCandidate] = useState<Proposal>();
  const [undo, setUndo] = useState<ReviewStep[]>([]);
  const [redo, setRedo] = useState<ReviewStep[]>([]);
  const [compare, setCompare] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const blocked = !!candidate && candidate.before !== draft.text;
  const reviewing = !!candidate && compare && showDiff;
  const requirement = useRef<HTMLInputElement>(null);
  const documentMode = item.kind === "document";
  const selection = useRef<readonly [number, number]>([0, 0]);
  const memory = useContext(PageMemory);
  const cursor = "desk.source." + storageKey;
  useLayoutEffect(() => {
    const field = content.current?.querySelector("textarea");
    if (!field || compare || !memory) return;
    const range = memory.get(cursor) as [number, number] | undefined;
    if (range) {
      field.setSelectionRange(...range);
      selection.current = [field.selectionStart, field.selectionEnd];
    }
    field.scrollTop = Number(memory.get(cursor + ".scroll") ?? 0);
    const save = () => memory.set(cursor + ".scroll", field.scrollTop);
    field.addEventListener("scroll", save);
    return () => field.removeEventListener("scroll", save);
  }, [memory, cursor, mode, compare]);
  const [excerpt, setExcerpt] = useState("");
  const [unmapped, setUnmapped] = useState(false);
  const floating = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = floating.current;
    const area = content.current;
    if (!bar || !area || mode !== "rich" || !excerpt) return;
    const selected = window.getSelection();
    if (!selected?.rangeCount || !area.contains(selected.anchorNode)) return;
    const range = selected.getRangeAt(0).cloneRange();
    // 有空间时贴近选区，手机和滚出视口的选区沿用底部工具栏。
    const place = () => {
      const box = area.getBoundingClientRect();
      const rect = range.getBoundingClientRect();
      const top = rect.top - box.top;
      const fits = box.width > 480 && top > 46 && top < box.height && rect.height > 0;
      bar.classList.toggle("is-floating", fits);
      if (fits) {
        const y = top > bar.offsetHeight + 110 ? rect.top - bar.offsetHeight - 8 : rect.bottom + 8;
        if (y + bar.offsetHeight > box.bottom) return bar.classList.remove("is-floating");
        bar.style.top = y - bar.offsetParent!.getBoundingClientRect().top + "px";
      }
    };
    place();
    area.addEventListener("scroll", place);
    window.addEventListener("resize", place);
    return () => {
      area.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
    };
  }, [excerpt, mode, pending, candidate]);
  const table = item.kind === "table";
  const text = compare && candidate ? candidate.text : draft.text;
  const rows = table ? text.split("\n").map(r => r.split("\t")) : [];
  useEffect(() => {
    if (!studio?.jump) return;
    setExcerpt("");
    if (studio.jump.element) requirement.current?.focus();
    setInstruction(studio.jump.element ? studio.jump.error : "修复 " + item.title + " 第 " + studio.jump.line + " 行的错误：" + studio.jump.error);
  }, [studio?.jump]);
  const messages = services.messages;

  const initial = useRef(draft);
  useEffect(() => {
    if (draft === initial.current) return;
    // 连续键入合并写入，切换副本或离开页面时立即落盘。
    const save = () => writeStorageItem(storageKey, JSON.stringify(draft));
    const timer = window.setTimeout(() => setSaved(save()), 240);
    window.addEventListener("pagehide", save);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", save);
    };
  }, [draft, storageKey, item.text]);
  const latest = useRef(draft);
  latest.current = draft;
  useLayoutEffect(() => () => {
    if (latest.current !== initial.current) writeStorageItem(storageKey, JSON.stringify(latest.current));
  }, [storageKey, item.text]);

  useEffect(() => {
    if (!pending || services.chatBusy) return;
    // 只认本次请求紧邻的完整回复，普通追问和失败消息不能进入应用流程。
    const index = messages.findIndex(m => m.role === "user" && m.id > pending.last && m.content === pending.prompt);
    if (index === -1) return;
    const reply = messages[index + 1];
    if (!reply || reply.role !== "assistant") return;
    setPending(undefined);
    const body = answerBody(reply.content);
    const replacement = item.kind === "document" ? body : body.replace(/^(?:\x60{3}|~~~)[^\n]*\n([\s\S]*?)\n(?:\x60{3}|~~~)$/, "$1");
    const cells = replacement.split("\n").map(row => row.split("\t"));
    if (!replacement.trim() || (reply.payload?.agent && reply.payload.agent.status !== "done") ||
      (table && (cells[0].length < Math.min(2, pending.before.split("\n")[0].split("\t").length) || cells.some(row => row.length !== cells[0].length)))) {
      setNotice("回复未完成或格式不符，请在对话中查看。");
      return;
    }
    const original = pending.before.slice(pending.start, pending.end);
    if (original === replacement) {
      setNotice("内容没有变化");
      return;
    }
    const prefix = pending.before.slice(0, pending.start);
    const suffix = pending.before.slice(pending.end);
    const parts = documentMode ? compareBlocks(original, replacement) : [{ before: original, after: replacement }];
    setCandidate({ before: pending.before, text: prefix + replacement + suffix, prefix, suffix, parts, choices: parts.map(() => 0) });
    setShowDiff(documentMode || item.kind === "code");
    setUnmapped(false);
    setOutline(false);
    setRedo([]);
    setCompare(true);
    setExcerpt("");
    setInstruction("");
  }, [pending, messages, services.chatBusy, item.kind, table, documentMode]);

  function selectRange(range?: readonly [number, number] | null) {
    setUnmapped(range === null);
    const value = range ? draft.text.slice(...range) : "";
    // 将选区首尾的空白留在原稿中，防止改写后相邻段落粘连。
    if (range) selection.current = [range[0] + value.length - value.trimStart().length, range[1] - value.length + value.trimEnd().length];
    setExcerpt(value.trim());
  }

  // 快照只保留本标签的审阅动作，普通输入仍由文本编辑器管理撤销栈。
  function moveReview(forward: boolean) {
    const stack = forward ? redo : undo;
    const step = stack.at(-1);
    if (!step) return;
    const current = { text: draft.text, candidate };
    setUndo(forward ? [...undo, current] : undo.slice(0, -1));
    setRedo(forward ? redo.slice(0, -1) : [...redo, current]);
    setDraft({ ...draft, text: step.text });
    setRevision(v => v + 1);
    setCandidate(step.candidate);
    setCompare(!!step.candidate);
    setShowDiff(documentMode || item.kind === "code");
    setExcerpt("");
    setNotice(forward ? "已重做" : "已撤销");
  }

  function decide(index: number, choice: number) {
    if (!candidate || blocked || (index >= 0 && candidate.choices[index] === choice)) return;
    const choices = candidate.choices.map((old, i) => index < 0 ? old || choice : i === index ? choice : old);
    const { parts, prefix, suffix } = candidate;
    const compose = (preview: boolean) => prefix + mergeChanges(parts, choices, preview) + suffix;
    const next = compose(false);
    const done = parts.every((part, i) => part.before === part.after || choices[i]);
    setUndo([...undo.slice(-29), { text: draft.text, candidate }]);
    setRedo([]);
    if (next !== draft.text) setDraft(checkpoint(draft, next));
    setRevision(v => v + 1);
    setCompare(!done);
    setCandidate(done ? undefined : { ...candidate, before: next, text: compose(true), choices });
    setNotice(done ? "审阅完成" : "");
  }

  function edit(value: string) {
    if (undo.length) setUndo([]);
    if (redo.length) setRedo([]);
    setUnmapped(false);
    setDraft({ ...draft, text: value });
    setNotice("");
    setExcerpt("");
  }

  function restore(value: string) {
    setUndo([]);
    setRedo([]);
    setUnmapped(false);
    setRevision(v => v + 1);
    setDraft(checkpoint(draft, value));
    setHistory(false);
    setCompare(false);
    setCandidate(undefined);
    setExcerpt("");
    setNotice("已保留修改前版本");
  }

  async function requestChange(action = instruction) {
    if (unmapped) return;
    const [start, end] = excerpt ? selection.current : [0, draft.text.length];
    const prompt = "请修改以下" + (excerpt ? "选段" : table ? "表格" : item.language ?? "文档") + "，只返回修改后的" +
      (table ? "完整 TSV 表格，列之间用制表符分隔" : "内容") + "，不要附加说明。\n要求：" + action.trim() + "\n\n" + (excerpt || draft.text).trimEnd();
    setInstruction(action);
    setPending({ prompt, before: draft.text, last: messages.at(-1)?.id ?? 0, start, end });
    setNotice("");
    try {
      if (await services.onSend(prompt, [], [], false) !== false) return;
    } catch { /* 发送失败时保持指令和副本供重试。 */ }
    setPending(undefined);
    setNotice("未发送成功，请重试");
  }

  function saveVersion() {
    setDraft(checkpoint(draft));
    setNotice("已记录版本");
  }

  return <div className="desk-editor" onKeyDownCapture={event => {
    if (pending || event.nativeEvent.isComposing || !(event.ctrlKey || event.metaKey) || event.target === requirement.current) return;
    const key = event.key.toLowerCase();
    const forward = key === "y" || (key === "z" && event.shiftKey);
    if ((forward && redo.length) || (key === "z" && !event.shiftKey && undo.length)) {
      event.preventDefault();
      event.stopPropagation();
      moveReview(forward);
    }
  }}>
    <div className="desk-tools">
      <Tabs value={mode} onValueChange={v => { setMode(String(v)); selectRange(); setShowDiff(false); }}>
        <TabsList aria-label="工作台视图">
          <TabsTrigger value="edit">{item.kind === "document" ? "源码" : "编辑"}</TabsTrigger>
          {item.kind === "document" && <TabsTrigger value="rich">富文本</TabsTrigger>}
          {studio && <TabsTrigger value="split">联动</TabsTrigger>}
          <TabsTrigger value="preview">预览</TabsTrigger>
        </TabsList>
      </Tabs>
      <span />
      {item.kind === "document" && <button type="button" aria-label="文档大纲" disabled={reviewing} title="文档大纲" aria-expanded={outline}
        onClick={() => setOutline(!outline)}><ListTree /></button>}
      <button type="button" title="保存版本" aria-label="保存版本" disabled={compare} onClick={saveVersion}><Save /></button>
      <button type="button" title="版本记录" aria-label="版本记录" aria-expanded={history} onClick={() => setHistory(!history)}><History /></button>
      <button type="button" title="复制内容" aria-label="复制内容" onClick={async () => {
        try { await navigator.clipboard.writeText(text); setNotice("已复制"); }
        catch { setNotice("复制失败，请手动选择"); }
      }}><Copy /></button>
      <button type="button" title="导出副本" aria-label="导出副本" onClick={() => table
        ? downloadText(tableRowsToCsv(rows), "表格.csv", "text/csv")
        : downloadText(text, item.kind === "code" ? item.title.split("/").at(-1)! : item.title.replace(/[\\/:*?"<>|]/g, "-") + ".md")}><Download /></button>
    </div>
    {history && <nav className="desk-list" aria-label="版本记录">
      <button type="button" onClick={() => restore(item.text)}>恢复原文</button>
      {draft.versions.map((v, i) => <button type="button" key={i} disabled={draft.text === v} onClick={() => restore(v)}>
        <History />{i + 1} · {v.slice(0, 32) || "空白"}（{v.length} 字符）</button>)}
    </nav>}
    {(candidate || undo.length > 0 || redo.length > 0) && <div className="desk-review">
      <strong role="status">{blocked ? "副本已变动，不能覆盖" : candidate ? "待审阅 · " + candidate.parts.filter((part, i) => part.before !== part.after && !candidate.choices[i]).length + " 处" : "审阅记录"}</strong>
      <button type="button" aria-label="撤销审阅" title="撤销审阅" disabled={!undo.length || !!pending} onClick={() => moveReview(false)}><Undo2 /></button>
      <button type="button" aria-label="重做审阅" title="重做审阅" disabled={!redo.length || !!pending} onClick={() => moveReview(true)}><Redo2 /></button>
      {candidate && <>
        {(documentMode || studio) && <button type="button" aria-pressed={reviewing} onClick={() => {
          setCompare(true); setShowDiff(!reviewing); setOutline(false);
        }}>{reviewing ? "看结果" : "看差异"}</button>}
        <button type="button" onClick={() => setCompare(!compare)}>{compare ? "查看当前" : "查看建议"}</button>
        <button type="button" disabled={blocked} title="接受所有未决定的段落" onClick={() => decide(-1, 1)}><Check />应用</button>
        <button type="button" title="放弃剩余建议" onClick={() => {
          if (!blocked) return decide(-1, -1);
          setCandidate(undefined);
          setCompare(false);
        }}>放弃</button>
      </>}
    </div>}
    {reviewing && <ChangeReview code={!!studio} {...candidate} blocked={blocked} decide={decide} />}
    <div className="desk-body" hidden={reviewing} onKeyDown={event => {
      if (outline && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.stopPropagation();
        setOutline(false);
      }
    }}>
      {outline && <DocumentOutline text={text} content={content} onClose={() => setOutline(false)} />}
      <div className="desk-content" ref={content} onPointerDown={event => {
        if (outline && event.currentTarget.parentElement!.clientWidth < 680) setOutline(false);
      }}>
        {mode === "rich" ? <Suspense fallback={<p role="status">正在加载编辑器…</p>}>
        <RichDocument storageKey={storageKey} onRange={selectRange} key={revision + ":" + compare} text={text} readOnly={compare} onSource={() => setMode("edit")} onSave={saveVersion}
          onEdit={(value, first) => {
            edit(value);
            if (first) setDraft(checkpoint(draft, value));
            setNotice("");
          }} />
      </Suspense> :
        table ? <div className="desk-grid"><table><tbody>{rows.map((row, i) =>
        <tr key={i}>{row.map((cell, j) => <td key={j}>{preview || compare ? cell :
          <input aria-label={"第 " + (i + 1) + " 行第 " + (j + 1) + " 列"} value={cell} onChange={e => {
            rows[i][j] = e.target.value.replace(/\t/g, " ");
            edit(rows.map(r => r.join("\t")).join("\n"));
          }} />}</td>)}</tr>)}</tbody></table>
        {!preview && !compare && <div><button type="button" onClick={() => edit(text + "\n" + "\t".repeat(rows[0].length - 1))}><Plus />添加行</button>
          <button type="button" onClick={() => edit(rows.map(row => row.join("\t") + "\t").join("\n"))}><Plus />添加列</button></div>}
      </div> : studio ? <div className="studio-canvas" data-split={mode === "split"}>
        <div hidden={preview}>
          <Suspense fallback={<p role="status">正在加载代码编辑器…</p>}>
            <CodeEditor storageKey={storageKey} key={revision + ":" + compare + item.language} text={text} ext={item.language!} readOnly={compare}
              jump={studio.jump} edit={edit} select={selectRange} save={saveVersion} />
          </Suspense>
        </div>
        {mode === "split" && <StudioDivider />}
        {studio.active && mode !== "edit" && <CodePreview studio={studio} text={text} />}
      </div> : preview ? <article><MarkdownContent allowRemoteImages={false}>{text || "暂无内容"}</MarkdownContent></article> :
        <textarea aria-label="工作台正文" value={text} readOnly={compare} spellCheck={false}
          placeholder="在这里整理对话笔记…" onChange={e => edit(e.target.value)}
          onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); if (!compare) saveVersion(); } }}
          onSelect={e => {
            const { selectionStart, selectionEnd } = e.currentTarget;
            if (!compare) {
              memory?.set(cursor, [selectionStart, selectionEnd]);
              selectRange([selectionStart, selectionEnd]);
            }
          }} />}
      </div>
    </div>
    <footer className="desk-status">
      <span>{table ? rows.length + " 行 × " + rows[0].length + " 列" : (item.language ?? "Markdown") + " · " + text.length + " 字符"}</span>
      <span role="status">{!saved ? "本机保存失败，请导出" : compare ? "建议预览" : notice || (draft.text === item.text && !draft.versions.length ? "原文副本" : "本机草稿")}</span>
    </footer>
    {!candidate && <div className="desk-assist">
      {unmapped && <p role="status">无法准确定位选段，请切换到源码选取，或取消选择。</p>}
      {excerpt && !pending && <div ref={floating} className="inline-actions" role="group" aria-label="选段修改" onMouseDown={e => e.preventDefault()}>
        <span><Sparkles size={14} />已选 {excerpt.length} 字符</span>
        {(studio ? ["修复", "优化", "添加注释"] : ["润色", "精简", "扩写", "翻译"]).map(action => <button type="button" key={action} disabled={services.chatBusy}
          title={"发送选段并" + action} onClick={() => void requestChange(studio ? action + "所选代码" : action === "翻译" ? "中文翻译为英文，其他语言翻译为简体中文" : action + "选段，保留原意、格式与段落结构")}>{action}</button>)}
        <button type="button" onClick={() => requirement.current?.focus()}>自定义</button>
        <button type="button" onClick={() => insert("关于「" + excerpt + "」，")}>引用选段追问</button>
        <button type="button" aria-label="取消选段" onClick={() => selectRange()}><X /></button>
      </div>}
      <form onSubmit={e => { e.preventDefault(); void requestChange(); }}>
        <Sparkles size={17} />
        <input ref={requirement} aria-label="修改要求" placeholder={pending ? "团团正在修改…" : excerpt ? "让团团修改所选内容…" : "让团团修改当前副本…"} value={instruction} disabled={!!pending} onChange={e => setInstruction(e.target.value)} />
        {pending ? <button type="button" aria-label="取消等待建议" onClick={() => setPending(undefined)}><X /></button> :
          <button type="submit" disabled={unmapped || services.chatBusy || !instruction.trim() || !draft.text.trim()} title="将内容和修改要求发送到对话" aria-label="发送修改要求"><ArrowUp /></button>}
      </form>
    </div>}
  </div>;
}

function Slides({ item, insert }: { item: Extract<WorkItem, { kind: "slides" }>; insert: DeskProps["insert"] }) {
  const [index, setIndex] = useState(0);
  const [error, setError] = useState(false);
  const pptx = item.pptx;
  return <>
    <div className="desk-tools">
      <button type="button" aria-label="上一页" disabled={!index} onClick={() => setIndex(index - 1)}><ChevronLeft /></button>
      {index + 1} / {item.pages.length}
      <button type="button" aria-label="下一页" disabled={index + 1 === item.pages.length} onClick={() => setIndex(index + 1)}><ChevronRight /></button>
      <span />
      {pptx && <button type="button" onClick={() => void item.service.activity.download(pptx).catch(() => setError(true))}><Download />下载 PPTX</button>}
    </div>
    {error && <p role="alert">下载失败，请重试</p>}
    <div className="desk-content">
      <PresentationPageImage key={index} artifact={item.pages[index]} service={item.service} page={index + 1} />
      <button type="button" onClick={() => insert("请为《" + item.title + "》第 " + (index + 1) + " 页提出修改建议：")}><Sparkles />针对本页追问</button>
      <nav className="desk-pages">{item.pages.map((page, i) => <button type="button" key={page.id} aria-label={"第 " + (i + 1) + " 页"} aria-current={i === index} onClick={() => setIndex(i)}>
        <PresentationPageImage artifact={page} thumbnail service={item.service} page={i + 1} />{i + 1}</button>)}</nav>
    </div>
  </>;
}

function Picture({ item, services }: { item: Extract<WorkItem, { kind: "image" }>; services: DeskProps["services"] }) {
  const [asset, setAsset] = useState(item.asset);
  const [data, setData] = useState<{ url: string; file: Blob }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const load = services.onLoadAttachment;
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    setData(undefined);
    setError("");
    void load(asset, controller.signal).then(({ file }) => {
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(file);
      controller.signal.addEventListener("abort", () => URL.revokeObjectURL(url));
      setData({ url, file });
    }).catch(() => { if (!controller.signal.aborted) setError("无法加载原图"); });
    return () => controller.abort();
  }, [asset, attempt, load]);
  if (!load) return <p>当前无法读取原图</p>;
  const download = data && (() => downloadBlob(data.file, asset.original_filename));
  if (services.onEditGeneratedImage && asset.origin === "generated") return <ImageEditor attachment={asset} url={data?.url ?? ""}
    onEdit={services.onEditGeneratedImage} onNavigate={setAsset} loadError={error} onReload={() => setAttempt(attempt + 1)} onDownload={download} />;
  return <div className="desk-content">{data ? <><img src={data.url} alt={asset.original_filename} /><button type="button" onClick={download}>下载图片</button></> : error || "加载中…"}</div>;
}
