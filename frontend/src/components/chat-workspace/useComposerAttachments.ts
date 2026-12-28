import { useLayoutEffect, useRef, useState } from "react";
import { chatAttachmentKind, MAX_CHAT_ATTACHMENTS } from "../../features/chat/attachment-formats";
import type { ChatAttachment, ChatWorkspaceProps } from "../../features/chat/types";
import type { useConversationAttachments } from "./useConversationAttachments";

type ComposerAttachmentOptions = Pick<ChatWorkspaceProps,
  "attachmentBusy" | "readingScope" | "currentConversationId" | "draftFiles" | "onDraftFilesChange"
> & {
  pendingAttachments: ChatAttachment[];
  onUpload: ReturnType<typeof useConversationAttachments>["uploadAttachment"];
};

type Upload = {
  id: number;
  file: File;
  phase: "queued" | "uploading" | "parsing" | "failed" | "invalid";
  error?: string;
  preview?: string;
  controller?: AbortController;
  draftIndex?: number;
};

function validate(file: File, quickMode: boolean, total: number, images: number) {
  const kind = chatAttachmentKind(file.name);
  if (quickMode && kind !== "document") return "PPT 制作支持 Word（DOCX）、文字版 PDF、TXT 或 Markdown。";
  if (!kind) return "仅支持图片（PNG、JPG、WEBP）或文档（PDF、DOCX、TXT、MD）。";
  if (!file.size) return "附件文件为空。";
  const limit = kind === "image" ? 10 : 8;
  if (file.size > limit * 1024 * 1024) return `附件不能超过 ${limit}MB。`;
  if (total >= MAX_CHAT_ATTACHMENTS) return "一次最多附加 8 个文件。";
  if (kind === "image" && images >= 4) return "一次最多附加 4 张图片。";
}

/** 根据当前会话和已选附件管理上传队列，返回输入事件、文件状态及发送限制。 */
export function useComposerAttachments(props: ComposerAttachmentOptions) {
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const draftFiles = props.draftFiles ?? [];
  const sequence = useRef(0);
  const queue = useRef<Upload[]>([]);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const pendingImages = props.pendingAttachments.filter(item => item.kind === "image").length;
  const limitError = props.pendingAttachments.length > MAX_CHAT_ATTACHMENTS ? "一次最多附加 8 个文件，请移除多余的附件。"
    : pendingImages > 4 ? "一次最多附加 4 张图片，请移除多余的图片。" : "";

  useLayoutEffect(() => {
    setUploads([]);
    return () => {
      for (const job of queue.current) {
        job.controller?.abort();
        if (job.preview) URL.revokeObjectURL(job.preview);
      }
      queue.current = [];
    };
  }, [props.currentConversationId, props.readingScope]);

  // 连续粘贴、拖放共享同一队列，立即占位，避免等待下一次渲染时超出并发上限。
  function schedule() {
    const active = queue.current.filter(job => job.controller).length;
    for (const job of queue.current.filter(item => item.phase === "queued").slice(0, 2 - active)) {
      job.controller = new AbortController();
      job.phase = "uploading";
      const { signal } = job.controller;
      void props.onUpload(job.file, job.id, signal, () => {
        if (signal.aborted) return;
        job.phase = "parsing";
        setUploads(queue.current.map(item => ({ ...item })));
      }).then(() => {
        if (signal.aborted) return;
        if (job.draftIndex !== undefined && props.currentConversationId !== null) {
          props.onDraftFilesChange?.(props.currentConversationId, draftFiles.filter((_, index) => index !== job.draftIndex));
        }
        removeJob(job);
      }, error => {
        if (signal.aborted) return;
        job.controller = undefined;
        job.phase = "failed";
        job.error = error instanceof Error && error.message ? error.message : "附件上传或解析失败，请重试。";
        schedule();
      });
    }
    setUploads(queue.current.map(item => ({ ...item })));
  }

  function removeJob(job: Upload) {
    if (job.preview) URL.revokeObjectURL(job.preview);
    queue.current = queue.current.filter(item => item !== job);
    schedule();
  }

  function cancelUpload(id: number) {
    const job = queue.current.find(item => item.id === id);
    if (!job) return;
    job.controller?.abort();
    if (job.error && job.draftIndex !== undefined && props.currentConversationId !== null) {
      props.onDraftFilesChange?.(props.currentConversationId, draftFiles.filter((_, index) => index !== job.draftIndex));
    }
    removeJob(job);
  }

  function retryUpload(id: number) {
    const job = queue.current.find(item => item.id === id && item.phase === "failed");
    if (!job) return;
    job.phase = "queued";
    job.error = undefined;
    schedule();
  }

  function selectAttachments(files: File[], quickMode = false, draftIndex?: number) {
    if (props.attachmentBusy || !props.currentConversationId) return;
    const reserved = [...draftFiles.filter((_, index) => index !== draftIndex),
      ...queue.current.filter(job => job.phase !== "invalid" && job.draftIndex === undefined).map(job => job.file)];
    let total = props.pendingAttachments.length + reserved.length;
    let images = pendingImages + reserved.filter(file => chatAttachmentKind(file.name) === "image").length;
    for (const file of files) {
      const error = validate(file, quickMode, total, images);
      const job: Upload = { id: ++sequence.current, file, phase: error ? "invalid" : "queued", error, draftIndex };
      queue.current.push(job);
      if (error) continue;
      total++;
      if (chatAttachmentKind(file.name) === "image") {
        images++;
        job.preview = URL.createObjectURL(file);
      }
    }
    schedule();
  }

  return {
    attachmentInputRef, draftFiles, hasDraftFiles: draftFiles.length > 0, uploads, selectAttachments, cancelUpload, retryUpload,
    limitError, sendBlocked: Boolean(uploads.length || limitError || draftFiles.length || props.attachmentBusy),
  };
}
