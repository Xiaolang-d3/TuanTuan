import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ChatAttachment, ChatWorkspaceProps } from "../../features/chat/types";
import { readStorageItem, removeStorageItem, writeStorageItem } from "../../storage";
import "./attachment-draft.css";

type DraftRef = { id: string; vision: boolean };

function readRefs(key: string): DraftRef[] {
  const raw = readStorageItem(key);
  if (!raw) return [];
  try {
    const refs: unknown = JSON.parse(raw);
    if (Array.isArray(refs) && refs.every(item => typeof item?.id === "string" && typeof item.vision === "boolean")) return refs;
  } catch { /* 存储可能被截断，仅清理本会话损坏的引用。 */ }
  removeStorageItem(key);
  return [];
}

/** 仅持久化已上传的会话附件引用。恢复完成前阻止发送，避免漏传或跨会话带入附件。 */
export function useAttachmentDraft(
  props: Pick<ChatWorkspaceProps, "currentConversationId" | "readingScope" | "onListDraftAttachments">,
  pending: ChatAttachment[], visionIds: string[],
  setPending: Dispatch<SetStateAction<ChatAttachment[]>>, setVision: Dispatch<SetStateAction<string[]>>,
) {
  const id = props.currentConversationId;
  const key = props.readingScope && props.onListDraftAttachments && id ? `tuantuan-attachment-draft:${props.readingScope}:${id}` : "";
  const load = useRef(props.onListDraftAttachments);
  load.current = props.onListDraftAttachments;
  const [ready, setReady] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [missing, setMissing] = useState(0);
  useEffect(() => {
    setError("");
    setMissing(0);
    if (!id || !load.current || !key || !readRefs(key).length) {
      setReady(key);
      return;
    }
    setReady("");
    const controller = new AbortController();
    void load.current(id, controller.signal).then(files => {
      if (controller.signal.aborted) return;
      // 发送或移除可能在加载期间完成，以此时仍保留的引用为准。
      const refs = readRefs(key);
      const valid = new Map(files.filter(item => item.parse_status === "parsed").map(item => [item.id, item]));
      const restored = refs.flatMap(ref => valid.get(ref.id) ?? []);
      const images = refs.filter(ref => ref.vision && valid.get(ref.id)?.kind === "image").map(ref => ref.id);
      setPending(current => [...restored, ...current.filter(item => !valid.has(item.id) || !refs.some(ref => ref.id === item.id))]);
      setVision(current => [...new Set([...images, ...current])]);
      setMissing(refs.length - restored.length);
      setReady(key);
    }, () => {
      if (!controller.signal.aborted) setError("暂时无法恢复附件，草稿已保留。");
    });
    return () => controller.abort();
  }, [id, key, attempt, setPending, setVision]);

  // 切换会话的首帧仍可能持有上一会话的列表，等校验完成再写入新键。
  useEffect(() => {
    if (!key || key !== ready || missing) return;
    if (!pending.length) return removeStorageItem(key);
    writeStorageItem(key, JSON.stringify(pending.map(file => ({ id: file.id, vision: visionIds.includes(file.id) }))));
  }, [key, ready, pending, visionIds, missing]);

  const restoringDraft = key !== ready || missing > 0;
  const draftRecovery = restoringDraft && key ? <div className="attachment-draft-recovery" role={error || missing ? "alert" : "status"}>
    {error ? <>{error}<button type="button" onClick={() => setAttempt(n => n + 1)}>重试</button>
      <button type="button" onClick={() => { setError(""); setReady(key); }}>放弃恢复附件</button></>
      : missing ? <>{missing} 个附件已失效，请重新添加或确认移除。<button type="button" onClick={() => setMissing(0)}>移除失效附件</button></>
        : "正在恢复草稿附件…"}
  </div> : null;
  const forgetDraftItems = useCallback((ids: Set<string>) => {
    if (!key) return;
    const remaining = readRefs(key).filter(item => !ids.has(item.id));
    if (!remaining.length) return removeStorageItem(key);
    writeStorageItem(key, JSON.stringify(remaining));
  }, [key]);
  return { restoringDraft, draftRecovery, forgetDraftItems };
}
