import { Brain } from "lucide-react";
import { useState } from "react";
import { contextExcludeLimit, type ChatContextOptions, type ChatWorkspaceProps } from "../../features/chat/types";
import type { MemorySummary } from "../../types";
import { ActionButton } from "../ui";
import "./context-memory.css";

type Props = {
  ids: number[];
  options: ChatContextOptions;
  change?: (next: ChatContextOptions, feedback: string) => void;
  onLoadMemory?: ChatWorkspaceProps["onLoadMemory"];
  onEditMemory?: (id: number, summary: string) => Promise<void>;
  onDeleteMemory?: (id: number) => Promise<void>;
};

/** 按回答中的编号加载长期记忆。修改和删除影响所有会话，暂停只更新当前会话选项。 */
export function ContextMemory(props: Props) {
  // 切换命中列表时丢弃旧的确认状态和进行中的读取结果。
  return props.ids.length ? <MemoryList key={props.ids.join(",")} {...props} /> : null;
}

function MemoryList({ ids, options, change, onLoadMemory, onEditMemory, onDeleteMemory }: Props) {
  const [items, setItems] = useState<MemorySummary[] | "loading" | "failed">();
  const [action, setAction] = useState<{ id: number; kind: "edit" | "delete" }>();
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState<"pending" | "failed">();
  const muted = options.excluded_memories ?? [];
  const pending = status === "pending";
  const full = muted.length >= contextExcludeLimit;

  async function loadMemory() {
    if (!onLoadMemory) return;
    setItems("loading");
    try {
      const memory = await onLoadMemory();
      setItems(memory.enabled ? memory.items.filter(item => ids.includes(item.id)) : []);
    } catch {
      setItems("failed");
    }
  }

  function cancel() {
    setAction(undefined);
    setStatus(undefined);
    setDraft("");
  }

  async function submit(request: () => Promise<void>, success: () => void) {
    setStatus("pending");
    try {
      await request();
    } catch {
      setStatus("failed");
      return;
    }
    cancel();
    success();
  }

  return <details className="ctx-disclosure" onToggle={event => {
    if (event.currentTarget.open && !action && items !== "loading") void loadMemory();
  }}>
    <summary><Brain size={15} /> 相关记忆 · {ids.length} 条</summary>
    {onLoadMemory && <small>显示当前可用的记忆，内容可能与回答时不同。</small>}
    {full && <small>最多暂停 {contextExcludeLimit} 条记忆，请先恢复已有记忆。</small>}
    {items === "failed" ? <ActionButton variant="ghost" size="sm" onClick={loadMemory}>读取失败，点击重试</ActionButton>
      : !Array.isArray(items) ? (onLoadMemory ? "读取中…" : "无法读取记忆内容") : ids.map(id => {
        const item = items.find(entry => entry.id === id);
        if (!item) return <div className="ctx-memory" key={id}>此记忆已不可用</div>;
        const mode = action?.id === id ? action.kind : undefined;
        const paused = muted.includes(id);
        return <div className="ctx-memory" key={id}>
          {mode === "edit" ? <textarea autoFocus aria-label="记忆内容" rows={3} maxLength={500} disabled={pending}
            value={draft} onChange={event => setDraft(event.target.value)} /> : <span>{item.summary}</span>}
          {mode && <small>{mode === "edit" ? "保存将更新长期记忆，影响所有对话。" : "永久删除这条长期记忆？此操作影响所有对话，无法撤销。"}</small>}
          {mode && status === "failed" && <p role="alert">{mode === "edit" ? "保存失败，草稿已保留，请重试。" : "删除失败，请重试。"}</p>}
          <div className="ctx-memory-actions">
            {!mode && change && <ActionButton size="sm" variant="ghost" disabled={options.pause_memory || (full && !paused)} onClick={() => {
              const turn_ids = options.once?.turn_ids ?? [];
              const memory_ids = options.once?.memory_ids.filter(value => value !== id) ?? [];
              change({ ...options, once: turn_ids.length || memory_ids.length ? { turn_ids, memory_ids } : undefined,
                excluded_memories: paused ? muted.filter(value => value !== id) : [...muted, id]
              }, paused ? "已恢复此条记忆" : "已暂停此条记忆");
            }}>{paused ? "恢复使用" : "暂停此条"}</ActionButton>}
            {!action && onEditMemory && <ActionButton size="sm" variant="ghost" onClick={() => {
              setDraft(item.summary);
              setAction({ id, kind: "edit" });
            }}>编辑</ActionButton>}
            {!action && onDeleteMemory && <ActionButton size="sm" variant="ghost" className="ctx-delete"
              onClick={() => setAction({ id, kind: "delete" })}>删除</ActionButton>}
            {mode && <ActionButton size="sm" variant="ghost" disabled={pending} onClick={cancel}>取消</ActionButton>}
            {/* 保存后重新读取脱敏结果，不把原始草稿当作已存记忆。 */}
            {mode === "edit" && onEditMemory && <ActionButton size="sm" disabled={pending || !draft.trim()}
              onClick={() => submit(() => onEditMemory(id, draft.trim()), loadMemory)}>保存</ActionButton>}
            {mode === "delete" && onDeleteMemory && <ActionButton size="sm" variant="danger" disabled={pending}
              onClick={() => submit(() => onDeleteMemory(id), () => setItems(items.filter(entry => entry.id !== id)))}>确认删除</ActionButton>}
          </div>
        </div>;
      })}
  </details>;
}
