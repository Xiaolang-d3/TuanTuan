import { contextExcludeLimit, type ChatContextOptions, type ContextPreview } from "../../features/chat/types";
import { ActionButton } from "../ui";

type Props = {
  preview: ContextPreview;
  options: ChatContextOptions;
  change?: (next: ChatContextOptions, text: string) => void;
};

/** 展示本轮预计携带内容，隔离建议仅在用户确认后应用。 */
export function NextContext({ preview, options, change }: Props) {
  const { estimated_tokens: tokens, context_limit: limit, items = [] } = preview;
  const percent = limit && tokens != null ? Math.floor(tokens * 1000 / limit) / 10 : null;
  const included = items.filter(item => item.included).length;
  return <section className="ctx-usage ctx-next">
    <h4>下轮预估输入 {percent !== null && <b>{percent}%</b>}</h4>
    <p><strong>{tokens?.toLocaleString() ?? "未知"}</strong> {limit ? `/ ${limit.toLocaleString()} tokens` : "tokens · 上限未知"}</p>
    {percent !== null && <progress aria-label="下轮预估占用" max={100} value={percent} />}
    {percent !== null && percent >= 70 && <p role="status">{percent >= 95 ? "建议带摘要开启新对话。" : "建议在管理中预览压缩或精简历史。"}</p>}
    <small>仅估算可见文本。图片、系统指令、工具和动态检索用量待确定，记忆匹配可能变化。</small>
    <details className="ctx-disclosure">
      <summary>下轮清单 · 带入 {included} 项，排除 {items.length - included} 项</summary>
      {items.map((item, index) => <div key={index} className="ctx-row">
        <span>{item.label}</span><small>{item.included ? "带入" : "排除"} · {item.reason}</small>
      </div>)}
    </details>
    {preview.warnings?.map((text, index) => <p key={index}>{text}</p>)}
    {preview.suggestions?.map(({ kind, reason, turn_ids, memory_ids }, index) => {
      const excluded_turns = [...new Set([...options.excluded_turns, ...turn_ids])];
      const excluded_memories = [...new Set([...(options.excluded_memories ?? []), ...memory_ids])];
      const overflow = Math.max(excluded_turns.length, excluded_memories.length) > contextExcludeLimit;
      return <div key={index} className="ctx-goal">
        <h4>{kind === "topic" ? "可能切换了话题" : "要求可能冲突"}</h4>
        <div>{reason}</div>
        <small>{[...turn_ids.map(id => `问答 #${id}`), ...memory_ids.map(id => `记忆 #${id}`)].join("、")}</small>
        {overflow && <small>问答和记忆各最多排除 {contextExcludeLimit} 项，请先恢复部分内容。</small>}
        {change && <ActionButton size="sm" disabled={overflow} onClick={() => change({ ...options, excluded_turns, excluded_memories,
          once: { turn_ids: [...(options.once?.turn_ids ?? []), ...turn_ids], memory_ids: [...(options.once?.memory_ids ?? []), ...memory_ids] }
        }, "已仅对下轮排除")}>{kind === "topic" ? "仅本轮隔离" : "仅本轮排除"}</ActionButton>}
      </div>;
    })}
  </section>;
}
