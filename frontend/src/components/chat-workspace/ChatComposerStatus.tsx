import { ArrowUpRight, RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { continuationPrefix } from "../../durable-agent-run";
import { ActionButton } from "../ui/ActionButton";
import { ComposerClarification } from "../../features/chat/MessagePresentation";
import type { ChatClarification, ChatMessage, ChatWorkspaceProps } from "../../features/chat/types";

type ChatComposerStatusProps = Pick<ChatWorkspaceProps,
  "chatBusy" | "latestAgent" | "modelChecking" | "modelUnavailable" | "onCancelTask"
  | "onOpenModelSettings" | "onRetry" | "onSend" | "onSuggestedAction"
  | "retryDraft" | "sendError" | "taskCancelBusy" | "waitingForUser"
  | "messages" | "contextOptions" | "onRetryCompact" | "onPreviewContext" | "onStartFromSummary"
> & {
  clarification: ChatClarification | null;
  webSearchActive: boolean;
  onRefineQuestion: (text: string, reselect: boolean) => void;
};

function ContextRecovery({ question, assistantId, canRetry, onRetryCompact, onRefineQuestion, onPreviewContext,
  onStartFromSummary, contextOptions }: ChatComposerStatusProps & { question: ChatMessage; assistantId: number; canRetry: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const preview = useRef<AbortController | null>(null);
  useEffect(() => () => preview.current?.abort(), []);
  const hasAttachments = Boolean(question.payload?.attachments?.length);

  async function transfer() {
    if (!onPreviewContext || !onStartFromSummary) return;
    setPending(true);
    setError("");
    const controller = new AbortController();
    preview.current = controller;
    try {
      // 原问题完整追加到新草稿，摘要只覆盖之前的历史，已绑定附件不自动转移。
      const { summary } = await onPreviewContext({
        pause_memory: false, compact: false, excluded_attachments: [], ...contextOptions,
        excluded_turns: [...new Set([...(contextOptions?.excluded_turns ?? []), question.id])],
      }, question.content, [], [], controller.signal);
      if (controller.signal.aborted) return;
      if (!await onStartFromSummary([summary, question.content].filter(Boolean).join("\n\n"))) {
        setError("未创建新对话，请重试。");
      }
    } catch {
      if (!controller.signal.aborted) setError("无法生成摘要草稿，请重试。");
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <section className="chat-retry-prompt" aria-label="上下文超限">
      <TriangleAlert size={14} />
      <span role="status">{error || (hasAttachments ? "上下文超限。精简附件或新开对话时，请重新选择需要的文件。" : "上下文超出模型上限，原问题已保留。")}</span>
      {canRetry && onRetryCompact && <ActionButton size="sm" disabled={pending}
        onClick={() => void onRetryCompact(question, assistantId)}>压缩后重试</ActionButton>}
      <ActionButton size="sm" disabled={pending} onClick={() => onRefineQuestion(question.content, hasAttachments)}>
        {hasAttachments ? "精简附件" : "精简问题"}
      </ActionButton>
      {onPreviewContext && onStartFromSummary && <ActionButton size="sm" disabled={pending} onClick={() => void transfer()}>
        {pending ? "准备摘要…" : "带摘要开新对话"}
      </ActionButton>}
    </section>
  );
}

/** 在输入区呈现当前任务的澄清、确认和恢复操作。 */
export function ChatComposerStatus(props: ChatComposerStatusProps) {
  const { clarification, webSearchActive } = props;
  const continuation = props.retryDraft?.reason === "interrupted" && props.retryDraft.partialContent;
  const syncOnly = props.retryDraft?.syncOnly;
  const last = props.messages.at(-1);
  const agent = last?.payload?.agent;
  const instruction = props.latestAgent?.error?.message?.trim();
  const draftText = props.retryDraft?.content.startsWith(continuationPrefix) ? "继续写" : props.retryDraft?.content;
  const original = last?.role === "user" ? last : props.messages.at(-2);
  const alreadyShown = props.retryDraft?.reason === "interrupted" && original?.role === "user" && original.content === draftText;
  const question = !props.chatBusy && !props.retryDraft && last?.role === "assistant" && last.id > 0
    && agent?.status === "failed" && (agent.error?.code === "context_window_exceeded" || agent.error?.code === "model_context_limit")
    ? [...props.messages].reverse().find(item => item.role === "user" && item.id > 0) : undefined;
  return (
    <>
      {clarification && !props.chatBusy ? (
        <ComposerClarification
          clarification={clarification}
          busy={props.taskCancelBusy}
          onChoose={(text) => { void props.onSend(text, [], [], webSearchActive); }}
          onCancel={props.onCancelTask}
        />
      ) : props.waitingForUser ? (
        <section className="task-prompt attention" aria-label="当前任务提醒">
          <span className="task-prompt-icon"><TriangleAlert size={16} /></span>
          <div className="task-prompt-copy">
            <strong>{instruction && !last?.content.includes(instruction) ? instruction : "请确认是否继续当前任务。"}</strong>
          </div>
          <div className="task-prompt-actions">
            <button className="task-action-button" onClick={props.onSuggestedAction}>
              继续处理<ArrowUpRight size={14} />
            </button>
            <button className="task-cancel-button" onClick={props.onCancelTask} disabled={props.taskCancelBusy}>
              {props.taskCancelBusy ? "结束中…" : "结束任务"}
            </button>
          </div>
        </section>
      ) : null}

      {question && agent && last && <ContextRecovery {...props} key={last.id} question={question} assistantId={last.id}
        canRetry={agent.rounds <= 1 && !agent.assets?.length && agent.events.every(event =>
          ["agent_planner", "agent_thinking", "agent_run_state", "model_provider"].includes(event.tool_name))} />}
      {props.modelChecking ? <div className="chat-retry-prompt" role="status">正在检查模型服务…</div> : null}
      {props.modelUnavailable || props.sendError || (props.retryDraft && !props.chatBusy) ? (
        <section
          className="chat-retry-prompt"
          role={props.modelUnavailable || props.sendError ? "alert" : undefined}
          aria-label={props.modelUnavailable ? "模型服务不可用" : syncOnly || props.retryDraft?.reason === "interrupted" ? "任务恢复提示" : "消息发送失败"}
        >
          <TriangleAlert size={14} />
          <span>{props.modelUnavailable || props.sendError
            ? `${props.modelUnavailable || props.sendError}${props.retryDraft && !syncOnly ? " 输入内容已保留。" : ""}`
            : continuation ? "已保留部分回答，是否继续？"
            : props.retryDraft?.reason === "interrupted"
              ? props.retryDraft.progress ? `上次中断时${props.retryDraft.progress.message}` : "上次任务意外中断，可从最近检查点继续"
              : "上一条消息未发送成功"}</span>
          {props.modelUnavailable ? <button type="button" onClick={props.onOpenModelSettings}>去设置模型</button> : null}
          {props.retryDraft && !props.chatBusy && (props.onRetry || (!syncOnly && props.retryDraft.reason !== "interrupted")) ? <button type="button" onClick={() => {
            const draft = props.retryDraft;
            if (!draft) return;
            if (props.onRetry) {
              void props.onRetry(draft);
              return;
            }
            void props.onSend(draft.content, draft.attachmentIds, draft.visionAttachmentIds, webSearchActive,
              webSearchActive ? draft.webSearchTopic : undefined, webSearchActive ? draft.webSearchSourcePreference : undefined);
          }}><RefreshCw size={12} />{syncOnly ? "同步状态" : continuation ? "继续写" : props.retryDraft.reason === "interrupted" ? "继续执行" : "重试"}</button> : null}
          {draftText && !alreadyShown ? <details><summary>查看保留的内容</summary><p style={{ whiteSpace: "pre-wrap" }}>{draftText}</p></details> : null}
        </section>
      ) : null}
    </>
  );
}
