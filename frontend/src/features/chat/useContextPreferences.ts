import { useEffect, useState } from "react";
import { readStorageItem, writeStorageItem } from "../../storage";
import type { ChatContextOptions } from "./types";

type Snapshot = {
  id: number;
  options: ChatContextOptions & { history_until: number; snapshot_summary: string };
};

const defaults: ChatContextOptions = { compact: false, pause_memory: false, excluded_turns: [], excluded_attachments: [] };

type Preferences = {
  options?: ChatContextOptions;
  snapshots: Snapshot[];
};

// 只持久化偏好和引用定位字段，避免附带的消息正文、预览差异或运行数据进入本机存储。
const storageFields = [
  "options", "snapshots", "id", "compact", "auto_compact", "pause_memory", "pinned_turns", "excluded_memories",
  "excluded_turns", "excluded_attachments", "history_until", "snapshot_summary", "references",
  "kind", "conversation_id", "message_id", "source_id", "once", "turn_ids", "memory_ids",
];

function validOptions(value: ChatContextOptions) {
  return typeof value?.compact === "boolean" && typeof value.pause_memory === "boolean"
    && (value.auto_compact === undefined || typeof value.auto_compact === "boolean")
    && Array.isArray(value.excluded_turns) && value.excluded_turns.every(Number.isInteger)
    && Array.isArray(value.excluded_attachments) && value.excluded_attachments.every(id => typeof id === "string")
    && [value.pinned_turns, value.excluded_memories].every(ids => ids === undefined || (Array.isArray(ids) && ids.every(Number.isInteger)))
    && (value.once === undefined || (Array.isArray(value.once?.turn_ids) && value.once.turn_ids.every(Number.isInteger)
      && Array.isArray(value.once.memory_ids) && value.once.memory_ids.every(Number.isInteger)))
    && (value.history_until == null || (Number.isInteger(value.history_until) && value.history_until > 0))
    && (value.snapshot_summary === undefined || typeof value.snapshot_summary === "string")
    && (value.references === undefined || (Array.isArray(value.references) && value.references.every(ref =>
      ["web", "document", "turn"].includes(ref?.kind) && Number.isInteger(ref.message_id)
      && Number.isInteger(ref.conversation_id) && typeof ref.source_id === "string")));
}

function readPreferences(key: string | undefined): Preferences {
  const raw = key && readStorageItem(key);
  if (!raw) return { snapshots: [] };
  try {
    const { options, snapshots } = JSON.parse(raw) as Preferences;
    return {
      options: options && validOptions(options) ? options : undefined,
      snapshots: Array.isArray(snapshots) ? snapshots.filter(item => Number.isInteger(item?.id)
        && validOptions(item.options) && item.options.history_until && typeof item.options.snapshot_summary === "string") : [],
    };
  } catch {
    return { snapshots: [] };
  }
}

/** 按账号范围和会话编号管理本机偏好，返回当前选择、最多十步撤销及快照保存和删除方法。 */
export function useContextPreferences(scope: string | undefined, conversationId: number | null) {
  const key = scope && conversationId ? `tuantuan-context:${scope}:${conversationId}` : undefined;
  const initial = () => ({ key, conversationId, ...readPreferences(key), undo: [] as (ChatContextOptions | undefined)[], dirty: false });
  const [stored, setStored] = useState(initial);
  const [failed, setFailed] = useState<string>();
  // 在本次渲染就切换到对应会话，避免发送时短暂读到上一个账号的选择。
  const current = stored.key === key && stored.conversationId === conversationId ? stored : initial();
  if (current !== stored) setStored(current);
  useEffect(() => {
    if (!current.dirty || !key) return;
    const { options, snapshots } = current;
    setFailed(writeStorageItem(key, JSON.stringify({ options, snapshots }, storageFields)) ? undefined : key);
  }, [key, current]);

  function update(edit: (state: typeof current) => Partial<typeof current>) {
    if (!conversationId) return;
    setStored(state => state.key === key && state.conversationId === conversationId
      ? { ...state, ...edit(state), dirty: true } : state);
  }
  function onContextChange(options: ChatContextOptions) {
    update(state => ({ options, undo: [...state.undo, state.options].slice(-10) }));
  }
  function undo() {
    update(state => ({ options: state.undo.at(-1), undo: state.undo.slice(0, -1) }));
  }
  // 确认后从当前值和撤销记录移除已提交的本轮选择，保留等待期间新增的选择和独立快照。
  function consumeOnce() {
    const sent = current.options;
    if (!sent?.references?.length && !sent?.once) return;
    function consume(options?: ChatContextOptions) {
      if (!options) return;
      const references = options.references?.filter(item => !sent?.references?.includes(item));
      const { once } = options;
      if (!once || !sent?.once) return { ...options, references };
      const used = sent.once;
      const turn_ids = once.turn_ids.filter(id => !used.turn_ids.includes(id));
      const memory_ids = once.memory_ids.filter(id => !used.memory_ids.includes(id));
      return {
        ...options, references, once: turn_ids.length || memory_ids.length ? { turn_ids, memory_ids } : undefined,
        excluded_turns: options.excluded_turns.filter(id => !once.turn_ids.includes(id) || !used.turn_ids.includes(id)),
        excluded_memories: options.excluded_memories?.filter(id => !once.memory_ids.includes(id) || !used.memory_ids.includes(id)),
      };
    }
    update(state => ({ options: consume(state.options), undo: state.undo.map(consume) }));
  }
  function saveSnapshot(historyUntil: number, summary: string) {
    update(({ options, snapshots }) => ({ snapshots: [
      { id: (snapshots[0]?.id ?? 0) + 1, options: { ...(options ?? defaults), history_until: historyUntil, snapshot_summary: summary } },
      ...snapshots,
    ] }));
  }
  function deleteSnapshot(id: number) {
    update(({ snapshots }) => ({ snapshots: snapshots.filter(item => item.id !== id) }));
  }
  return {
    contextOptions: current.options, onContextChange, onUndoContext: current.undo.length ? undo : undefined,
    snapshots: current.snapshots, saveSnapshot, deleteSnapshot, consumeOnce, storageFailed: !key || failed === key,
  };
}
