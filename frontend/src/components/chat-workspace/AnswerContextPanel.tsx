import { ArrowUpRight, ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ContextMemory } from "./ContextMemory";
import { ContextSnapshots } from "./ContextSnapshots";
import { NextContext } from "./NextContext";
import { Popover, PopoverContent } from "../ui/Popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { webSourcesFromAgent } from "../../features/chat/MessagePresentation";
import type { AgentRunResult, ChatContextOptions, ChatWorkspaceProps, ContextPreview } from "../../features/chat/types";
import { ContextSources } from "./ContextSources";
import { ContextManagement, ContextReview } from "./ContextManagement";
import "./answer-context.css";

type PanelProps = Pick<ChatWorkspaceProps, "revisions" | "onLoadMemory" | "contextOptions" | "onContextChange" | "messages" | "onStartFromSummary"> & {
  agent?: AgentRunResult;
  conversationId?: number;
  contextPreferences?: ChatWorkspaceProps["contextPreferences"];
  otherConversations?: ChatWorkspaceProps["otherConversations"];
  onEditMemory?: ChatWorkspaceProps["onEditMemory"];
  onDeleteMemory?: ChatWorkspaceProps["onDeleteMemory"];
  draftKey?: string;
  draftText?: string;
  editing?: boolean;
  onPreviewContext?: (options: ChatContextOptions, signal?: AbortSignal) => Promise<ContextPreview>;
};
const defaults: ChatContextOptions = { pause_memory: false, compact: false, excluded_turns: [], excluded_attachments: [] };

function estimateDraftTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
  }
  return (text.length - ascii) + Math.ceil(ascii / 4);
}
const labels: Record<string, string> = {
  question: "当前问题", history: "历史对话", system: "系统指令", memory: "相关记忆",
  tools: "工具调用", web: "联网检索", documents: "附件与资料", other: "其他"
};

function Distribution({ counts }: { counts: Record<string, number> }) {
  const groups = Object.entries(counts).filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]);
  const total = groups.reduce((sum, [, count]) => sum + count, 0);
  if (!total) return null;
  return <section className="ctx-distribution">
    <h4>输入组成 <small>按请求文本字符估算</small></h4>
    <div className="ctx-bar" aria-hidden="true">{groups.map(([key, count]) =>
      <i key={key} style={{ flex: count }} />)}</div>
    <ul>{groups.map(([key, count]) => <li key={key} title={`${count.toLocaleString()} 字符`}>
      <i />{labels[key] ?? key}<span>{count / total < .01 ? "<1" : Math.round(100 * count / total)}%</span>
    </li>)}</ul>
  </section>;
}

/** 编辑中以当前草稿预估占用，空闲时保留上次实测；未知上限用虚线表示。 */
export function AnswerContextPanel(props: PanelProps) {
  const [open, setOpen] = useState(false);
  const [revision, refresh] = useState(0);
  const options = props.contextOptions ?? defaults;
  const load = useRef(props.onPreviewContext);
  useEffect(() => { load.current = props.onPreviewContext; });
  const draftTokens = estimateDraftTokens(props.draftText ?? "");
  const draftTokensRef = useRef(draftTokens);
  draftTokensRef.current = draftTokens;
  // 弹窗关闭时普通打字复用已有历史基准并在本地增量估算，打开面板或草稿外的配置变更时再请求后端。
  const key = props.draftKey && props.onPreviewContext && (props.editing || open)
    ? JSON.stringify([props.draftKey, options, revision, open ? (props.draftText ?? "") : ""]) : undefined;
  const [result, setResult] = useState<{ key: string; preview?: ContextPreview; baseDraftTokens: number }>();
  // 回调随工作区渲染重建，只按实际输入变化取消请求，并隔离迟到的结果。
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const baseDraftTokens = draftTokensRef.current;
      try {
        const preview = await load.current!(options, controller.signal);
        if (!controller.signal.aborted) setResult({ key, preview, baseDraftTokens });
      } catch {
        if (!controller.signal.aborted) setResult({ key, baseDraftTokens });
      }
    }, 300);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [key]);
  const basePreview = result?.key === key ? result?.preview : undefined;
  const preview = basePreview && props.draftText !== undefined && basePreview.estimated_tokens != null
    ? {
        ...basePreview,
        estimated_tokens: Math.max(0, basePreview.estimated_tokens + draftTokens - result!.baseDraftTokens),
      }
    : basePreview;
  const live = props.editing && key;
  const tokens = live ? preview?.estimated_tokens : props.agent?.answer_context?.input_tokens;
  const limit = live ? preview?.context_limit : props.agent?.answer_context?.context_limit;
  const percent = limit && tokens != null ? Math.floor(tokens * 1000 / limit) / 10 : null;
  const level = percent === null || percent < 70 ? "normal" : percent < 80 ? "notice" : percent < 95 ? "warning" : "critical";
  const adjusted = Boolean(options.references?.length || options.auto_compact || options.history_until || options.pinned_turns?.length || options.excluded_memories?.length || options.compact || options.pause_memory || options.excluded_turns.length || options.excluded_attachments.length);
  const pending = Boolean(key && result?.key !== key);
  const status = live && pending ? "正在估算下轮用量" : live && !preview ? "下轮估算失败" : percent !== null
    ? `${live ? "下轮预估" : "已用"} ${percent}%` : limit ? "输入用量未知" : "上限未知";
  return <Popover.Root onOpenChange={setOpen}>
    <Popover.Trigger className="chat-context-trigger" data-capacity={level} aria-label="查看回答上下文"
      aria-description={status} title={`上下文 · ${status}`}>
      <svg viewBox="0 0 40 40" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden="true">
        <circle cx="20" cy="20" r="17.5" opacity={percent === null ? .65 : .24} strokeDasharray={percent === null ? "3 3" : undefined} />
        {percent !== null && percent > 0 && <circle cx="20" cy="20" r="17.5" pathLength="100" transform="rotate(-90 20 20)"
          strokeDasharray={`${Math.min(percent, 100)} 100`} strokeLinecap="round" />}
      </svg>
      {adjusted && <i aria-label="已调整上下文" />}
    </Popover.Trigger>
    <PopoverContent side="top" align="end" sideOffset={9} className="answer-context" data-capacity={level} aria-label="回答上下文">
      <ContextBody {...props} options={options} preview={preview} pending={pending} failed={Boolean(key && !pending && !preview)}
        refresh={() => refresh(value => value + 1)} />
    </PopoverContent>
  </Popover.Root>;
}

function ContextBody({ agent, messages, revisions, onLoadMemory, onContextChange, options, preview, pending, failed, refresh,
  onPreviewContext, onStartFromSummary, contextPreferences, otherConversations, conversationId, onEditMemory, onDeleteMemory }: PanelProps & {
  options: ChatContextOptions; preview?: ContextPreview; pending: boolean; failed: boolean; refresh: () => void;
}) {
  const [tab, setTab] = useState("overview");
  const [review, setReview] = useState<"compact" | "summary">();
  const [feedback, setFeedback] = useState<{ text: string; previous?: ChatContextOptions }>();
  const [memory, setMemory] = useState<Awaited<ReturnType<NonNullable<typeof onLoadMemory>>> | "failed">();
  const usage = agent?.answer_context;
  const percent = usage?.context_limit && usage.input_tokens != null ? Math.floor(usage.input_tokens * 1000 / usage.context_limit) / 10 : null;
  const ids = usage?.memory_ids ?? [];
  const undo = contextPreferences?.onUndoContext;
  const history = revisions?.messages ?? messages;
  const goal = history.filter(item => item.role === "user").at(-1)?.content || agent?.plan?.goal;
  const sources = agent ? webSourcesFromAgent(agent).length + (agent.evidence?.length ?? 0) + ids.length : 0;
  const previous = feedback?.previous;

  function change(next: ChatContextOptions, text: string) {
    onContextChange?.(next);
    setFeedback({ text, previous: options });
    setReview(undefined);
  }
  async function loadMemory() {
    if (!onLoadMemory) return;
    setMemory(undefined);
    try { setMemory(await onLoadMemory()); } catch { setMemory("failed"); }
  }
  const memoryList = ids.length ? <ContextMemory ids={ids} options={options} change={onContextChange && change}
    onLoadMemory={onLoadMemory} onEditMemory={onEditMemory && (async (id, summary) => { await onEditMemory(id, summary); refresh(); })}
    onDeleteMemory={onDeleteMemory && (async id => { await onDeleteMemory(id); refresh(); })} /> : null;
  return <>
    <header>{review && <button autoFocus aria-label="返回上下文" onClick={() => setReview(undefined)}><ChevronLeft size={18} /></button>}
      <h3>{review ? review === "compact" ? "压缩预览" : "编辑摘要" : "对话上下文"}</h3>
      <Popover.Close aria-label="关闭上下文"><X size={17} /></Popover.Close>
    </header>
    {review && onPreviewContext ? <ContextReview mode={review} load={() => onPreviewContext(options)} start={onStartFromSummary}
      compact={options.compact} apply={() => change({ ...options, compact: true }, "已启用历史压缩")} /> :
      <Tabs value={tab} onValueChange={value => setTab(String(value))}>
        <TabsList aria-label="上下文视图" activateOnFocus>
          <TabsTrigger value="overview">概览</TabsTrigger>
          <TabsTrigger value="sources">参考来源</TabsTrigger>
          <TabsTrigger value="manage">管理</TabsTrigger>
        </TabsList>
        <TabsContent value="overview">
          {pending && <small>正在估算下轮输入…</small>}
          {failed && <button className="ctx-link" onClick={refresh}>预估失败，点击重试</button>}
          {preview && <NextContext preview={preview} options={options} change={onContextChange && change} />}
          {agent && <section className="ctx-usage">
            <h4>最近一次执行输入 {percent !== null && <b>{percent}%</b>}</h4>
            <p>{usage?.input_tokens == null ? (usage?.context_limit ? `输入未知 / 上限 ${usage.context_limit.toLocaleString()} tokens` : "未记录输入用量") : <><strong>{usage.input_tokens.toLocaleString()}</strong>{usage.context_limit ? ` / ${usage.context_limit.toLocaleString()}` : ""} tokens{!usage.context_limit && <small> · 上限未知</small>}</>}</p>
            {percent !== null && <progress aria-label="上下文占用" value={percent} max={100} />}
            {!preview && percent !== null && percent >= 70 && <p role="status">{percent >= 95 ? "上下文即将用尽，建议带摘要开启新对话。" : percent >= 80 ? "已接近上下文上限，建议预览压缩效果。" : "上下文已使用七成以上，可在管理中精简历史。"}</p>}
          </section>}
          {usage?.breakdown && <Distribution counts={usage.breakdown} />}
          {goal && <div className="ctx-goal"><small>最近任务</small><p>{goal}</p></div>}
          {Boolean(usage?.history_count) && <button className="ctx-row" onClick={() => setTab("manage")}>可压缩历史消息 · {usage?.history_count}<ChevronRight size={16} /></button>}
          {sources > 0 && <button className="ctx-row" onClick={() => setTab("sources")}>查看参考来源 · {sources} 条<ChevronRight size={16} /></button>}
          {memoryList}
          {onPreviewContext && onStartFromSummary && <button className="ctx-row ctx-link" onClick={() => setReview("summary")}>整理摘要并开启新对话<ArrowUpRight size={16} /></button>}
        </TabsContent>
        <TabsContent value="sources">{agent ? <ContextSources agent={agent} memory={memoryList} memoryCount={ids.length}
          answer={history.filter(item => item.role === "assistant" && item.payload?.agent).at(-1)} conversationId={conversationId}
          options={options} change={onContextChange && change} /> : <p>尚无回答来源</p>}</TabsContent>
        <TabsContent value="manage">
          {onContextChange && Boolean(options.references?.length) && <section className="ctx-settings">
            <h4>下轮指定引用 · {options.references?.length} 条</h4>
            {options.references?.map((ref, index) => <div className="ctx-row" key={index}>
              <span>{ref.kind === "turn" ? `对话 ${ref.conversation_id} · 问答 #${ref.message_id}` : ref.source_id}</span>
              <button className="ctx-link" onClick={() => change({ ...options, references: options.references?.filter(item => item !== ref) }, "已移除引用")}>移除</button>
            </div>)}
          </section>}
          {preview?.warnings?.map((text, i) => <p key={i}>{text}</p>)}
          {contextPreferences && onPreviewContext && <ContextSnapshots preferences={contextPreferences} messages={history}
            load={() => onPreviewContext(options)} change={change} />}
          {onContextChange ? <ContextManagement messages={history} options={options} change={change}
            otherConversations={otherConversations} loadConversation={revisions?.load}
            preview={onPreviewContext && (() => setReview("compact"))} reset={() => change(defaults, "已恢复默认设置")} /> : <p>当前会话无法调整上下文。</p>}
          {onLoadMemory && <details className="ctx-disclosure" onToggle={event => { if (event.currentTarget.open) void loadMemory(); }}>
            <summary>个人规则 · {options.pause_memory ? "已暂停注入" : "查看当前设置"}</summary>
            {memory === "failed" ? <button onClick={loadMemory}>读取失败，点击重试</button> : !memory ? "读取中…" :
              memory.enabled && memory.rules?.some(rule => rule.enabled) ? memory.rules.filter(rule => rule.enabled).map((rule, i) => <p key={i}>{rule.rule}</p>) : "当前没有启用的个人规则"}
          </details>}
        </TabsContent>
      </Tabs>}
    {!review && (feedback || undo) && <footer role="status">{feedback?.text ?? "上下文设置已调整"}{(undo || (!contextPreferences && previous)) && <button onClick={() => {
      if (undo) undo();
      if (!contextPreferences && previous) onContextChange?.(previous);
      setFeedback({ text: "已撤销上次调整" });
    }}>撤销</button>}</footer>}
  </>;
}
