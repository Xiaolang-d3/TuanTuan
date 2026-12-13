import { Brain, Files, Globe, History, Settings2 } from "lucide-react";
import { useState } from "react";
import { Popover, PopoverContent } from "../ui/Popover";
import { webSourcesFromAgent } from "../../features/chat/MessagePresentation";
import type { AgentRunResult, ChatWorkspaceProps } from "../../features/chat/types";

type PanelProps = Pick<ChatWorkspaceProps, "revisions" | "onLoadMemory" | "contextOptions" | "onContextChange" | "messages"> & { agent: AgentRunResult };

/** 展示最近一次回答的输入用量和本轮证据。展开时按 ID 获取当前可见的记忆。 */
export function AnswerContextPanel({ agent, onLoadMemory, messages, revisions, onContextChange,
  contextOptions: options = { pause_memory: false, compact: false, excluded_turns: [], excluded_attachments: [] } }: PanelProps) {
  const [memories, setMemories] = useState<string[]>();
  const usage = agent.answer_context;
  const limit = usage?.context_limit;
  const tokens = usage?.input_tokens;
  const percent = limit && tokens ? Math.round(tokens / limit * 100) : null;
  const sources = webSourcesFromAgent(agent);
  const evidence = agent.evidence ?? [];
  const documents = new Map(messages.filter(item => item.role === "user").flatMap(item =>
    item.payload?.attachments?.filter(file => file.kind === "document").map(file => [file.id, file.original_filename] as const) ?? []));
  const ids = usage?.memory_ids ?? [];
  const pinned = options.pinned_turns ?? [];
  const muted = options.excluded_memories ?? [];
  const turns = (revisions?.messages ?? messages).filter(item => item.role === "user" && item.id > 0);
  const goal = agent.plan?.goal || turns.at(-1)?.content;
  const [rules, setRules] = useState<string[]>();
  const [showAll, setShowAll] = useState(false);

  async function loadMemories() {
    if (!onLoadMemory) return;
    setMemories(undefined);
    try {
      const { items, enabled, rules = [] } = await onLoadMemory();
      setRules(enabled ? rules.filter(rule => rule.enabled).map(rule => rule.rule) : []);
      setMemories(ids.map(id => (enabled && items.find(item => item.id === id)?.summary) || "此记忆已不可用"));
    } catch {
      setRules(["暂时无法读取，请重新展开"]);
      setMemories(["暂时无法读取记忆，重新展开可重试"]);
    }
  }

  return (
    <Popover.Root>
      <Popover.Trigger className="chat-context-trigger" aria-label="查看回答上下文" title="查看回答上下文">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden="true">
          <circle cx="12" cy="12" r="9" opacity=".25" />
          {percent !== null ? <circle cx="12" cy="12" r="9" pathLength="100" strokeDasharray={Math.min(100, percent) + " 100"} transform="rotate(-90 12 12)" />
            : <circle cx="12" cy="12" r="1" />}
        </svg>
        {percent !== null && <span>{percent}%</span>}
        {(pinned.length > 0 || muted.length > 0 || options.compact || options.pause_memory || options.excluded_turns.length > 0 || options.excluded_attachments.length > 0) && <i aria-label="已调整上下文" />}
      </Popover.Trigger>
      <PopoverContent side="top" align="end" className="chat-context-popup" aria-label="回答上下文">
        <strong>最近回答的上下文 {percent !== null && <span>{percent}%</span>}</strong>
        {percent !== null && <progress aria-label="上下文占用" value={percent} max={100} />}
        <p>最后一次执行输入 {tokens?.toLocaleString() ?? "未知"} / {limit?.toLocaleString() ?? "上限未知"} tokens</p>
        {percent !== null && percent >= 80 && <p role="status">已接近上下文上限，建议整理要点后开启新对话。</p>}
        {goal && <div className="context-goal"><small>最近任务</small><p>{goal.slice(0, 110)}</p></div>}
        {revisions && <button type="button" className="context-branch" onClick={() => void revisions.branch(undefined,
          "请根据原对话整理任务摘要，保留目标、已确认的结论、限制和下一步。")}>在新对话中整理摘要 ↗</button>}
        <p><History size={15} /> 可压缩历史消息 · {usage?.history_count ?? "未知"}</p>
        {ids.length && onLoadMemory ? (
          <details onToggle={event => { if (event.currentTarget.open) void loadMemories(); }}>
            <summary><Brain size={15} /> 相关记忆 · {ids.length} 条</summary>
            <small>显示当前记忆内容，可能与回答时不同。</small>
            {memories?.map((text, index) => <p key={ids[index]}>{text}
              {onContextChange && <button type="button" className="context-link" disabled={options.pause_memory}
                onClick={() => onContextChange({ ...options, excluded_memories: muted.includes(ids[index])
                  ? muted.filter(id => id !== ids[index]) : [...muted, ids[index]] })}>
                {muted.includes(ids[index]) ? "恢复使用" : "暂停此条"}</button>}</p>) ?? "读取中…"}
          </details>
        ) : <p>相关记忆 · {usage ? ids.length : "未知"}</p>}
        {onLoadMemory && <details onToggle={event => { if (event.currentTarget.open) void loadMemories(); }}>
          <summary>个人规则 · {options.pause_memory ? "已暂停注入" : "查看当前设置"}</summary>
          {rules ? rules.length ? rules.map((rule, i) => <p key={i}>{rule}</p>) : <p>当前没有启用的个人规则</p> : "读取中…"}
        </details>}
        {muted.length > 0 && onContextChange && <button type="button" className="context-link"
          onClick={() => onContextChange({ ...options, excluded_memories: [] })}>恢复全部已暂停记忆（{muted.length}）</button>}
        {evidence.length ? <details>
          <summary><Files size={15} /> 资料片段 · {evidence.length} 条</summary>
          {evidence.map(item => <p key={item.citation_id}><b>{item.title}</b><br />{item.excerpt}</p>)}
        </details> : <p>无已记录的资料片段</p>}
        {sources.length ? <details>
          <summary><Globe size={15} /> 本轮联网检索 · {sources.length} 条</summary>
          {sources.map(item => <p key={item.url}><b>{item.title}</b><br />{item.snippet || item.url}</p>)}
        </details> : <p>无已记录的联网来源</p>}
        {onContextChange && <details className="chat-context-settings">
          <summary><Settings2 size={15} /> 管理上下文</summary>
          <small>仅对当前会话接下来的新请求生效，刷新页面后恢复默认。原消息会保留。</small>
          <label><input type="checkbox" checked={options.pause_memory}
            onChange={event => onContextChange({ ...options, pause_memory: event.target.checked })} />暂停注入记忆和个人规则</label>
          <label><input type="checkbox" checked={options.compact}
            onChange={event => onContextChange({ ...options, compact: event.target.checked })} />压缩历史</label>
          <small>早期长消息保留前 180 字，最近一轮与附件消息保留全文。</small>
          {documents.size > 0 && <h4>单独排除历史文档</h4>}
          {Array.from(documents, ([id, name]) => <label key={id}>
            <input type="checkbox" checked={options.excluded_attachments.includes(id)}
              onChange={event => onContextChange({ ...options, excluded_attachments: event.target.checked
                ? [...options.excluded_attachments, id] : options.excluded_attachments.filter(file => file !== id) })} />
            {name}
          </label>)}
          <h4>历史问答 · 已固定 {pinned.length} 条</h4>
          <small>固定后保留整轮正文，排除后跳过整轮及附件。</small>
          {(showAll ? turns : turns.slice(-8)).map(item => (
            <div key={item.id} className="context-turn">
              <button type="button" disabled={options.excluded_turns.includes(item.id) || (pinned.length >= 20 && !pinned.includes(item.id))}
                aria-pressed={pinned.includes(item.id)} onClick={() => onContextChange({ ...options,
                  pinned_turns: pinned.includes(item.id) ? pinned.filter(id => id !== item.id) : [...pinned, item.id] })}>
                {pinned.includes(item.id) ? "已固定" : "固定"}</button>
            <label key={item.id}><input type="checkbox" disabled={pinned.includes(item.id)} checked={options.excluded_turns.includes(item.id)}
              onChange={event => onContextChange({ ...options, excluded_turns: event.target.checked
                ? [...options.excluded_turns, item.id] : options.excluded_turns.filter(id => id !== item.id) })} />
              排除 · {item.content.slice(0, 56)} {item.payload?.attachments?.map(file => file.original_filename).join("、")}
            </label>
            </div>
          ))}
          {turns.length > 8 && <button type="button" onClick={() => setShowAll(!showAll)}>{showAll ? "仅看最近" : "显示全部历史"}</button>}
          <small>排除时不使用早期摘要。其他消息中的引用和新的检索仍可能包含相同内容。</small>
          <button type="button" onClick={() => onContextChange({ pause_memory: false, compact: false, excluded_turns: [], excluded_attachments: [] })}>恢复默认</button>
        </details>}
      </PopoverContent>
    </Popover.Root>
  );
}
