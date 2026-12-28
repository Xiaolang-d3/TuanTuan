import type { ChatMessage, ChatRetryDraft, RunProgress, WebSearchOptions } from "./features/chat/types";
import { webSearchOptionsFromMessage } from "./features/chat/webSearchOptions";

/** 续写请求保留断点，聊天记录按同一前缀识别自动生成的指令。 */
export const continuationPrefix = "请从以下回答的断点继续写，只补充后续内容，不重复已有文字或已完成的操作。\n\n";

/** 当前会话最近一次任务的服务端状态和原始授权。 */
export type DurableAgentRunSummary = {
  cancel_requested?: boolean;
  partial_content?: string;
  web_search_options?: WebSearchOptions | null;
  run_id: string;
  user_message_id?: number | null;
  status: "queued" | "running" | "waiting_user" | "completed" | "failed" | "cancelled" | "interrupted";
  can_resume: boolean;
  progress?: RunProgress;
};

/** 仅为最后一轮绑定的消息构建手动恢复操作，已停止或运行中的任务返回空。 */
export function interruptedRunRetryDraft(
  run: DurableAgentRunSummary | null,
  messages: ChatMessage[],
): ChatRetryDraft | null {
  if (!run || run.cancel_requested || ["cancelled", "queued", "running"].includes(run.status)) return null;
  const partialContent = run.status === "interrupted" ? run.partial_content?.trim() : undefined;
  if (!run.can_resume && !partialContent) return null;
  const userMessage = messages.at(-1);
  if (userMessage?.role !== "user" || userMessage.id !== run.user_message_id) return null;
  const attachments = userMessage.payload?.attachments ?? [];
  const search = run.web_search_options ?? webSearchOptionsFromMessage(userMessage);
  return {
    ...(partialContent ? { partialContent } : {}),
    ...(run.web_search_options || userMessage.payload?.web_search_options ? { webSearchOptions: search } : {}),
    content: userMessage.content,
    attachmentIds: attachments.map((attachment) => attachment.id),
    visionAttachmentIds: attachments
      .filter((attachment) => attachment.vision_status === "consented")
      .map((attachment) => attachment.id),
    webSearch: search.enabled,
    webSearchTopic: search.topic,
    webSearchSourcePreference: search.source_preference,
    ...(search.provider ? { webSearchProvider: search.provider } : {}),
    runId: run.run_id,
    ...(run.progress?.version === 1 && run.progress.run_id === run.run_id ? { progress: run.progress } : {}),
    reason: "interrupted"
  };
}
