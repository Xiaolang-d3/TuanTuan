import { useState } from "react";
import type { ChatContextOptions, ChatMessage, ContextPreview } from "../../features/chat/types";
import type { useContextPreferences } from "../../features/chat/useContextPreferences";
import { ActionButton } from "../ui";

type Props = {
  preferences: ReturnType<typeof useContextPreferences>;
  messages: ChatMessage[];
  load: () => Promise<ContextPreview>;
  change: (next: ChatContextOptions, feedback: string) => void;
};

type Draft = {
  snapshots: Props["preferences"]["snapshots"];
  options?: ChatContextOptions;
  until: number;
  summary?: string;
  failed?: boolean;
};

/** 用已保存的历史和预览摘要创建快照，恢复时只通过 change 更新输入偏好。 */
export function ContextSnapshots({ preferences, messages, load, change }: Props) {
  const { contextOptions, snapshots, saveSnapshot, deleteSnapshot } = preferences;
  const [draft, setDraft] = useState<Draft>();
  const summary = draft?.summary?.trim();
  // 忽略发送中的临时编号。已有历史限制时，保留生成摘要时实际选中的范围。
  const until = contextOptions?.history_until ?? messages.filter(item => item.id > 0).at(-1)?.id;
  if (draft && (draft.snapshots !== snapshots || draft.options !== contextOptions)) setDraft(undefined);

  async function create() {
    if (!until) return;
    const request = { snapshots, options: contextOptions, until };
    setDraft(request);
    try {
      const { summary } = await load();
      // 取消或切换会话后，旧请求不能覆盖新草稿。
      setDraft(current => current === request ? { ...request, summary } : current);
    } catch {
      setDraft(current => current === request ? { ...request, failed: true } : current);
    }
  }
  return <section className="ctx-settings">
    <h4>上下文快照{draft && !draft.failed
      ? <ActionButton size="sm" variant="ghost" onClick={() => setDraft(undefined)}>取消</ActionButton>
      : <ActionButton size="sm" disabled={!until} onClick={create}>创建快照</ActionButton>}</h4>
    <small>快照保存当前选择和摘要。恢复后，后续消息仍在对话中，但不会作为历史传入。</small>
    {preferences.storageFailed && <p role="alert">本机存储不可用，切换会话或刷新后会丢失更改。</p>}
    {contextOptions?.history_until != null && <div className="ctx-row">
      历史截至消息 #{contextOptions.history_until}（含）
      <ActionButton size="sm" onClick={() => change({ ...contextOptions, history_until: null, snapshot_summary: undefined },
        "已解除历史限制并移除快照摘要")}>解除历史限制</ActionButton>
    </div>}
    {draft?.failed && <p role="alert">无法读取摘要，请重新创建快照。</p>}
    {draft && !draft.failed && (draft.summary === undefined ? <p role="status">正在整理摘要…</p> :
      <div className="ctx-review">
        <small>快照摘要 · 截至消息 #{draft.until}（含）</small>
        <textarea autoFocus aria-label="快照摘要" rows={5} maxLength={2400} value={draft.summary}
          onChange={event => setDraft({ ...draft, summary: event.target.value })} />
        <ActionButton size="sm" variant="primary" disabled={!summary} onClick={() => {
          if (!summary) return;
          saveSnapshot(draft.until, summary);
          setDraft(undefined);
        }}>保存快照</ActionButton>
      </div>)}
    {snapshots.map(({ id, options }) => <details className="ctx-disclosure" key={id}>
      <summary>快照 {id} · {options.snapshot_summary.slice(0, 24)}</summary>
      <small>截至消息 #{options.history_until}（含）</small>
      <p>{options.snapshot_summary}</p>
      <ActionButton size="sm" onClick={() => change(options, "已恢复快照，后续消息仍保留")}>恢复快照</ActionButton>
      <ActionButton size="sm" variant="ghost" onClick={() => deleteSnapshot(id)}>删除快照</ActionButton>
    </details>)}
  </section>;
}
