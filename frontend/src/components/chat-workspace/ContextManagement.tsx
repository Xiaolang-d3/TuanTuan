import { Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { contextExcludeLimit as excludeLimit, type ChatContextOptions, type ChatMessage, type ChatWorkspaceProps, type ContextPreview } from "../../features/chat/types";
import { ActionButton } from "../ui";
import "./context-sources.css";
import "./context-management.css";

type Settings = {
  messages: ChatMessage[];
  otherConversations?: ChatWorkspaceProps["otherConversations"];
  loadConversation?: (id: number) => Promise<ChatMessage[]>;
  options: ChatContextOptions;
  change: (next: ChatContextOptions, feedback: string) => void;
  preview?: () => void;
  reset: () => void;
};

const modes = ["默认", "固定", "排除"] as const;
const pinLimit = 20;
const referenceLimit = 20;

// 与后端一致，以用户消息 ID 标识整轮，直到下一次提问。
function questionTurns(messages: ChatMessage[]) {
  const turns: { id: number; question: string; answers: string[] }[] = [];
  for (const item of messages) {
    if (item.id <= 0) continue;
    if (item.role === "user") {
      const question = item.content || item.payload?.attachments?.map(file => file.original_filename).join("、") || "空白提问";
      turns.push({ id: item.id, question, answers: [] });
      continue;
    }
    turns.at(-1)?.answers.push(item.content);
  }
  return turns;
}

/** 根据当前会话的消息和偏好渲染管理面板，每次调整通过 change 一次性回传，不修改原消息。 */
export function ContextManagement({ messages, options, change, preview, reset, otherConversations, loadConversation }: Settings) {
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<number[]>([]);
  const [conversation, setConversation] = useState("");
  const pinned = options.pinned_turns ?? [];
  const excluded = options.excluded_turns;
  const turns = useMemo(() => questionTurns(messages), [messages]);
  const needle = query.trim().toLowerCase();
  const shown = needle ? turns.filter(turn => [turn.question, ...turn.answers].some(text => text.toLowerCase().includes(needle)))
    : all ? turns : turns.slice(-8);
  const selection = new Set(selected);
  const ids = shown.map(turn => turn.id).filter(id => selection.has(id));
  const pinOverflow = new Set([...pinned, ...ids]).size > pinLimit;
  const excludeOverflow = new Set([...excluded, ...ids]).size > excludeLimit;
  const documents = useMemo(() => new Map(messages.filter(item => item.role === "user" && item.id > 0)
    .flatMap(item => item.payload?.attachments?.filter(file => file.kind === "document")
      .map(file => [file.id, file.original_filename] as const) ?? [])), [messages]);
  function select(targets: number[], mode: typeof modes[number]) {
    const chosen = new Set(targets);
    const keep = pinned.filter(value => !chosen.has(value));
    const skip = excluded.filter(value => !chosen.has(value));
    const count = targets.length === 1 ? "此轮" : `${targets.length} 轮`;
    const turn_ids = options.once?.turn_ids.filter(id => !chosen.has(id)) ?? [];
    const once = turn_ids.length || options.once?.memory_ids.length ? { turn_ids, memory_ids: options.once!.memory_ids } : undefined;
    change({ ...options, once, pinned_turns: mode === "固定" ? [...keep, ...targets] : keep,
      excluded_turns: mode === "排除" ? [...skip, ...targets] : skip }, mode === "默认" ? `${count}已恢复默认` : `已${mode}${count}问答`);
    setSelected([]);
  }
  function search(value: string) {
    setQuery(value);
    setSelected([]);
  }
  return <div className="ctx-settings">
    <small>这些设置仅影响当前会话后续请求，原消息会保留。</small>
    <div className="ctx-row"><label><input type="checkbox" checked={options.pause_memory} onChange={event =>
      change({ ...options, pause_memory: event.target.checked }, event.target.checked ? "已暂停记忆和规则" : "已恢复记忆和规则")} />暂停注入记忆和个人规则</label></div>
    {Boolean(options.excluded_memories?.length) && <button className="ctx-link" onClick={() => change({
      ...options, excluded_memories: [], once: options.once?.turn_ids.length ? { ...options.once, memory_ids: [] } : undefined
    }, "已恢复全部记忆")}>恢复全部已暂停记忆（{options.excluded_memories?.length}）</button>}
    <div className="ctx-row"><label><input type="checkbox" checked={options.compact} onChange={event =>
      change({ ...options, compact: event.target.checked }, event.target.checked ? "已启用历史压缩" : "已关闭历史压缩")} />压缩历史</label>
      {preview && <button className="ctx-link" onClick={preview}>预览压缩</button>}</div>
    <label><input type="checkbox" checked={options.auto_compact ?? false} onChange={event =>
      change({ ...options, auto_compact: event.target.checked }, event.target.checked ? "已启用自动压缩" : "已关闭自动压缩")} />接近上下文上限时自动压缩历史</label>
    <small>压缩会精简较早的长消息，保留最近一轮和固定问答的正文。</small>
    {loadConversation && otherConversations?.length ? <details className="ctx-disclosure ctx-other">
      <summary>引用其他会话的问答</summary>
      <select aria-label="选择其他会话" value={conversation} onChange={event => setConversation(event.target.value)}>
        <option value="">选择其他会话</option>
        {otherConversations.map(chat => <option key={chat.id} value={chat.id}>{chat.title}</option>)}
      </select>
      {conversation && <TurnPicker key={conversation} id={Number(conversation)} load={loadConversation} options={options} change={change} />}
    </details> : null}
    {documents.size > 0 && <details className="ctx-disclosure"><summary>单独排除历史文档 · {documents.size}</summary>
      {options.excluded_attachments.length >= excludeLimit && <small>最多排除 {excludeLimit} 份文档，请先恢复已有文档。</small>}
      {Array.from(documents, ([id, name]) => <label key={id}>
        <input type="checkbox" checked={options.excluded_attachments.includes(id)}
          disabled={options.excluded_attachments.length >= excludeLimit && !options.excluded_attachments.includes(id)} onChange={event => change({ ...options,
          excluded_attachments: event.target.checked ? [...options.excluded_attachments, id] : options.excluded_attachments.filter(file => file !== id)
        }, event.target.checked ? "已排除文档" : "已恢复文档")} />{name}</label>)}
    </details>}
    <h4>历史问答 <button className="ctx-link" onClick={() => { setSelected([]); reset(); }}>恢复默认</button></h4>
    <small>固定保留整轮正文，排除跳过整轮及附件，并停用早期摘要。其他引用和新检索仍可能包含相同内容。</small>
    {turns.length > 0 && <div className="context-source-search">
      <Search size={15} aria-hidden="true" />
      <input type="search" aria-label="搜索历史提问和回答" placeholder="搜索历史提问和回答" value={query}
        onChange={event => search(event.target.value)} onKeyDown={event => {
          if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
          event.stopPropagation();
          event.preventDefault();
          search("");
        }} />
    </div>}
    {shown.length ? <div className="ctx-row">
      <button className="ctx-link" onClick={() => setSelected(ids.length === shown.length ? [] : shown.map(turn => turn.id))}>
        {ids.length === shown.length ? "取消全选" : needle ? "全选匹配" : "全选当前"}
      </button>
      <span aria-live="polite" aria-atomic="true">{shown.length} 轮 · 已选 {ids.length} 轮</span>
    </div> : <p role="status">{needle ? "没有匹配的问答，试试其他关键词。" : "暂无历史问答。"}</p>}
    {ids.length > 0 && <div className="ctx-batch" role="group" aria-label="批量管理历史问答">
      {modes.map(mode => <ActionButton key={mode} size="sm" disabled={mode === "固定" ? pinOverflow : mode === "排除" && excludeOverflow}
        onClick={() => select(ids, mode)}>批量{mode === "默认" ? "恢复默认" : mode}</ActionButton>)}
    </div>}
    {(pinOverflow || pinned.length >= pinLimit) && <small>最多固定 {pinLimit} 轮，请减少选择或取消已有固定。</small>}
    {(excludeOverflow || excluded.length >= excludeLimit) && <small>最多排除 {excludeLimit} 轮，请减少选择或取消已有排除。</small>}
    {shown.map(item => {
      const fixed = pinned.includes(item.id);
      const temporary = options.once?.turn_ids.includes(item.id);
      const mode = excluded.includes(item.id) ? "排除" : fixed ? "固定" : "默认";
      const label = item.question.slice(0, 56);
      return <div className="ctx-turn" key={item.id}>
        <label><input type="checkbox" aria-label={`选择${label}`} checked={selection.has(item.id)} onChange={event =>
          setSelected(event.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))} />
          <span>{label}</span>
        </label>
        <div role="group" aria-label={label}>{modes.map(action =>
          <button key={action} aria-pressed={mode === action} disabled={mode !== action &&
            ((action === "固定" && !fixed && pinned.length >= pinLimit) || (action === "排除" && excluded.length >= excludeLimit))}
            onClick={() => select([item.id], action !== mode ? action : temporary && fixed ? "固定" : "默认")}>
            {action === mode && mode !== "默认" ? `${temporary ? "本轮" : ""}已${action}` : action}
          </button>)}</div>
      </div>;
    })}
    {!needle && turns.length > 8 && <button className="ctx-link" onClick={() => { setAll(!all); setSelected([]); }}>{all ? "仅看最近" : "显示全部历史"}</button>}
  </div>;
}

function TurnPicker({ id, load, options, change }: Pick<Settings, "options" | "change"> & {
  id: number; load: (id: number) => Promise<ChatMessage[]>;
}) {
  const [turns, setTurns] = useState<ReturnType<typeof questionTurns> | "failed">();
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState("");
  // 父层用会话 ID 作为 key，切换时丢弃旧选择及迟到的结果。
  useEffect(() => {
    let active = true;
    void load(id).then(data => {
      if (active) setTurns(questionTurns(data));
    }, () => { if (active) setTurns("failed"); });
    return () => { active = false; };
  }, [id, load, attempt]);
  if (!turns) return <p role="status">正在读取问答…</p>;
  if (turns === "failed") return <p role="alert">暂时无法读取会话。<button onClick={() => {
    setTurns(undefined); setAttempt(attempt + 1);
  }}>重试</button></p>;
  if (!turns.length) return <p role="status">此会话没有可引用的问答。</p>;
  const turn = turns.find(item => item.id === Number(selected));
  const references = options.references ?? [];
  const added = references.some(ref => ref.kind === "turn" && ref.conversation_id === id && ref.message_id === turn?.id);
  return <>
    <select aria-label="选择问答轮次" value={selected} onChange={event => setSelected(event.target.value)}>
      <option value="">选择问答轮次</option>
      {turns.map((item, i) => <option key={item.id} value={item.id}>第 {i + 1} 轮 · {item.question.slice(0, 56)}</option>)}
    </select>
    {turn && <>
      <div className="ctx-turn-preview" role="region" aria-label="问答预览" tabIndex={0}>
        <strong>提问</strong><p>{turn.question}</p>
        {turn.answers.length > 0 && <strong>回答</strong>}
        {turn.answers.map((answer, i) => <p key={i}>{answer}</p>)}
      </div>
      {references.length >= referenceLimit && <small>最多引用 {referenceLimit} 条，请先移除已有引用。</small>}
      <ActionButton size="sm" disabled={added || references.length >= referenceLimit} onClick={() => change({ ...options, references: [...references,
        { kind: "turn", conversation_id: id, message_id: turn.id, source_id: "" }] }, "已引用其他会话的一轮问答")}>
        {added ? "已引用此轮" : "引用此轮问答"}
      </ActionButton>
    </>}
  </>;
}

type Review = {
  mode: "compact" | "summary";
  load: () => Promise<ContextPreview>;
  start: ChatWorkspaceProps["onStartFromSummary"];
  compact: boolean;
  apply: () => void;
};

/** 打开时按当前输入取一次预览，关闭或重试后丢弃过期响应。 */
export function ContextReview({ mode, load, start, compact, apply }: Review) {
  const [result, setResult] = useState<ContextPreview>();
  const [draft, setDraft] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [startFailed, setStartFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void load().then(data => {
      if (!active) return;
      setResult(data);
      setDraft(data.summary);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [attempt]);
  if (failed) return <div className="ctx-review" role="alert">暂时无法读取历史。<button className="ctx-link" onClick={() => {
    setFailed(false); setAttempt(attempt + 1);
  }}>重试</button></div>;
  if (!result) return <p className="ctx-review" role="status">正在整理历史…</p>;
  if (mode === "summary" && start) return <div className="ctx-review">
    <small>初稿从当前选中的历史摘取。新对话只带入下方文字作为草稿，不会自动发送。</small>
    <textarea aria-label="摘要草稿" value={draft} onChange={event => setDraft(event.target.value)} rows={9} />
    {startFailed && <p role="alert">未能新建对话，草稿已保留，请重试。</p>}
    <button className="ctx-primary" disabled={saving || !draft.trim()} onClick={async () => {
      setSaving(true);
      setStartFailed(!await start(draft.trim()));
      setSaving(false);
    }}>{saving ? "正在创建…" : "带入新对话"}</button>
  </div>;
  return <div className="ctx-review">
    <h4>{result.before_chars.toLocaleString()} → {result.after_chars.toLocaleString()} 字符</h4>
    <small>按当前草稿和历史偏好预览，仅显示会截短的消息。</small>
    {result.changes.length === 0 && <p>当前没有需要压缩的历史消息。</p>}
    {result.changes.map((entry, i) => <section key={entry.message_id}>
      <h4>{entry.role === "user" ? "提问" : "回答"} · {i + 1}</h4><p>{entry.after}</p>
      <details className="ctx-disclosure"><summary>查看原文</summary><p>{entry.before}</p></details>
    </section>)}
    {compact ? <p>已启用历史压缩</p> : result.changes.length > 0 && <button className="ctx-primary" onClick={apply}>启用压缩</button>}
  </div>;
}
