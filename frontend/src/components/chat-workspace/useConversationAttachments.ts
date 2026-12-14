import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatAttachment, ChatWorkspaceProps } from "../../features/chat/types";

import { useAttachmentDraft } from "./useAttachmentDraft";

type AttachmentOptions = Pick<ChatWorkspaceProps,
  | "readingScope" | "onListDraftAttachments"
  | "currentConversationId" | "libraryAttachments" | "onLibraryAttachmentsConsumed"
  | "onUploadAttachment" | "onRemoveAttachment" | "onAttachmentInvalid"
>;

/** 管理当前对话的待发附件、视觉附件标记和本地预览 URL。 */
export function useConversationAttachments(props: AttachmentOptions) {
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const uploadOrder = useRef(new Map<string, number>());
  const previewUrlsRef = useRef<Record<string, string>>({});
  const [localFiles, setLocalFiles] = useState<Record<string, File>>({});
  const currentConversationRef = useRef(props.currentConversationId);
  currentConversationRef.current = props.currentConversationId;
  const [visionAttachmentIds, setVisionAttachmentIds] = useState<string[]>([]);
  const { forgetDraftItems, draftRecovery, restoringDraft } = useAttachmentDraft(
    props, pendingAttachments, visionAttachmentIds, setPendingAttachments, setVisionAttachmentIds,
  );
  const removalsRef = useRef(new Map<number, string>());
  const [removals, setRemovals] = useState<ReadonlyMap<number, string>>(() => new Map());
  const removingAttachmentId = props.currentConversationId === null ? undefined : removals.get(props.currentConversationId);

  const clearSubmittedAttachments = useCallback((conversationId: number, ids: string[]) => {
    const submitted = new Set(ids);
    forgetDraftItems(submitted);
    if (currentConversationRef.current !== conversationId) return;
    for (const id of ids) {
      const url = previewUrlsRef.current[id];
      if (url) URL.revokeObjectURL(url);
      delete previewUrlsRef.current[id];
    }
    setPreviewUrls({ ...previewUrlsRef.current });
    setPendingAttachments(current => current.filter(item => !submitted.has(item.id)));
    setLocalFiles(current => Object.fromEntries(Object.entries(current).filter(([id]) => !submitted.has(id))));
    setVisionAttachmentIds(current => current.filter(id => !submitted.has(id)));
  }, [forgetDraftItems]);

  const clearSentAttachments = useCallback(() => {
    // 回答完成时可能已切换对话，仅清除提交时的会话和附件。
    if (!pendingAttachments.length || !props.currentConversationId) return;
    clearSubmittedAttachments(props.currentConversationId, pendingAttachments.map(item => item.id));
  }, [props.currentConversationId, pendingAttachments, clearSubmittedAttachments]);

  useEffect(() => {
    Object.values(previewUrlsRef.current).forEach((url) => URL.revokeObjectURL(url));
    previewUrlsRef.current = {};
    setPendingAttachments([]);
    setPreviewUrls({});
    setLocalFiles({});
    uploadOrder.current.clear();
    setVisionAttachmentIds([]);
  }, [props.currentConversationId, props.readingScope]);

  useEffect(() => {
    const imported = props.libraryAttachments;
    if (!imported || imported.conversationId !== props.currentConversationId) return;
    setPendingAttachments(current => [...current, ...imported.attachments.filter(item => !current.some(existing => existing.id === item.id))]);
    const consented = imported.attachments.filter(item => item.kind === "image" && item.vision_status === "consented");
    if (consented.length) setVisionAttachmentIds(current => [...new Set([...current, ...consented.map(item => item.id)])]);
    props.onLibraryAttachmentsConsumed?.();
  }, [props.currentConversationId, props.libraryAttachments, props.onLibraryAttachmentsConsumed]);

  useEffect(() => () => {
    Object.values(previewUrlsRef.current).forEach((url) => URL.revokeObjectURL(url));
  }, []);

  const uploadAttachment = useCallback(async (file: File, order: number, signal: AbortSignal, onParsing: () => void) => {
    const attachment = await props.onUploadAttachment(file, signal, onParsing);
    if (signal.aborted || currentConversationRef.current !== props.currentConversationId) {
      void props.onRemoveAttachment(attachment.id).catch(() => undefined);
      return;
    }
    // 重试沿用选择时的序号，已恢复的附件保留原有顺序。
    uploadOrder.current.set(attachment.id, order);
    const positions = new Map(uploadOrder.current);
    const compare = (a: string, b: string) => (positions.get(a) ?? -1) - (positions.get(b) ?? -1);
    setPendingAttachments(current => [...current, attachment].sort((a, b) => compare(a.id, b.id)));
    setLocalFiles(current => ({ ...current, [attachment.id]: file }));
    if (attachment.kind === "image") {
      previewUrlsRef.current[attachment.id] = URL.createObjectURL(file);
      setPreviewUrls({ ...previewUrlsRef.current });
      setVisionAttachmentIds(current => [...current, attachment.id].sort(compare));
    }
  }, [props.onUploadAttachment, props.onRemoveAttachment, props.currentConversationId]);

  const removePendingAttachment = useCallback(async (attachmentId: string) => {
    const conversationId = currentConversationRef.current;
    if (conversationId === null || removalsRef.current.has(conversationId)) return false;
    removalsRef.current.set(conversationId, attachmentId);
    setRemovals(new Map(removalsRef.current));
    try {
      await props.onRemoveAttachment(attachmentId);
      clearSubmittedAttachments(conversationId, [attachmentId]);
      return currentConversationRef.current === conversationId;
    } catch (error) {
      if (currentConversationRef.current === conversationId) {
        props.onAttachmentInvalid(error instanceof Error ? error.message : "移除附件失败，请重试。");
      }
      return false;
    } finally {
      removalsRef.current.delete(conversationId);
      setRemovals(new Map(removalsRef.current));
    }
  }, [clearSubmittedAttachments, props.onRemoveAttachment, props.onAttachmentInvalid]);

  return {
    pendingAttachments, previewUrls, localFiles, visionAttachmentIds, removingAttachmentId,
    uploadAttachment, removePendingAttachment, clearSubmittedAttachments, clearSentAttachments, restoringDraft, draftRecovery,
  };
}
