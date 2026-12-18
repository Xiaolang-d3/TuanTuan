import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../features/chat/types";
import { useChatRun } from "../../features/chat/useChatRun";
import { ChatComposerStatus } from "./ChatComposerStatus";

const runAgent = vi.hoisted(() => vi.fn());
vi.mock("@ag-ui/client", () => ({ HttpAgent: class { runAgent = runAgent; } }));

const question: ChatMessage = { id: 11, role: "user", content: "核对原稿", created_at: "", payload: { attachments: [
  { id: "doc", kind: "document", source_revision: "v1", original_filename: "原稿.txt", parse_status: "parsed" },
] } };
const failed: ChatMessage = { id: 12, role: "assistant", content: "模型输入过长", created_at: "", payload: { agent: {
  provider: "test", platform: "manual", rounds: 1, status: "failed", events: [],
  error: { code: "context_window_exceeded", message: "模型输入过长", retryable: false },
} } };
const options = { excluded_turns: [3], excluded_attachments: [], pause_memory: true, compact: false };
const props = {
  chatBusy: false, taskCancelBusy: false, waitingForUser: false, webSearchActive: false, retryDraft: null,
  clarification: null, messages: [question, failed], contextOptions: options, latestAgent: failed.payload!.agent,
  onCancelTask: vi.fn(), onSuggestedAction: vi.fn(), onSend: vi.fn(), onRefineQuestion: vi.fn(),
  onRetryCompact: vi.fn(), onPreviewContext: vi.fn(), onStartFromSummary: vi.fn(),
};

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("超限恢复允许精简附件或将摘要和完整问题带入未发送草稿", async () => {
  props.onPreviewContext.mockResolvedValue({ summary: "项目摘要" });
  props.onStartFromSummary.mockResolvedValue(true);
  render(<ChatComposerStatus {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "精简附件" }));
  expect(props.onRefineQuestion).toHaveBeenCalledWith(question.content, true);
  fireEvent.click(screen.getByRole("button", { name: "带摘要开新对话" }));
  await waitFor(() => expect(props.onStartFromSummary).toHaveBeenCalledWith("项目摘要\n\n核对原稿"));
  expect(props.onPreviewContext.mock.calls[0][0].excluded_turns).toEqual([3, 11]);
  expect(props.onSend).not.toHaveBeenCalled();
  expect(props.onRetryCompact).not.toHaveBeenCalled();
});

it("普通确认只提示一次，并保留继续和结束操作", () => {
  const agent = { ...failed.payload!.agent!, status: "waiting_user" as const, error: { code: "waiting", message: "请先打开文件。", retryable: false } };
  render(<ChatComposerStatus {...props} waitingForUser latestAgent={agent} messages={[question, { ...failed, content: "等待文件", payload: { agent } }]} />);
  expect(screen.getByLabelText("当前任务提醒").textContent).toBe("请先打开文件。继续处理结束任务");
  fireEvent.click(screen.getByRole("button", { name: "继续处理" }));
  expect(props.onSuggestedAction).toHaveBeenCalledOnce();
});

it("其他失败不会显示上下文恢复操作", () => {
  const other = { ...failed.payload!.agent!, error: { code: "request_timeout", message: "超时", retryable: true } };
  render(<ChatComposerStatus {...props} latestAgent={other} messages={[question, { ...failed, payload: { agent: other } }]} />);
  expect(screen.queryByRole("button", { name: "压缩后重试" })).toBeNull();
});

it("切换会话后丢弃旧摘要，已执行工具的失败只可编辑或转移草稿", async () => {
  const unsafe = { ...failed.payload!.agent!, events: [{ round: 1, tool_call_id: "write", tool_name: "write", status: "done", message: "完成" }] };
  const { rerender } = render(<ChatComposerStatus {...props} messages={[question, { ...failed, payload: { agent: unsafe } }]} />);
  expect(screen.queryByRole("button", { name: "压缩后重试" })).toBeNull();
  props.onPreviewContext.mockResolvedValueOnce({ summary: "旧摘要" });
  fireEvent.click(screen.getByRole("button", { name: "带摘要开新对话" }));
  rerender(<ChatComposerStatus {...props} messages={[]} />);
  await act(async () => {});
  expect(props.onStartFromSummary).not.toHaveBeenCalled();
});

function setupRun(fetchJson = vi.fn()) {
  const currentConversationIdRef = { current: 1 };
  return renderHook(() => useChatRun({
    apiBase: "/api", accessToken: "", currentConversationId: 1, currentConversationIdRef,
    selectedSkillId: "different", fetchJson, setErrorMessage: vi.fn(), setNoticeMessage: vi.fn(),
    refreshConversations: async () => [], onLibraryChanged: async () => {},
  }));
}

const selected = { ...options, references: [{ kind: "turn" as const, conversation_id: 1, message_id: 2, source_id: "" }] };

it("发送被拒保留引用，服务端接收后即使模型失败也只带入一次", async () => {
  const { result } = setupRun();
  const submitted = { ...selected, excluded_turns: [3, 7], excluded_memories: [5, 8] };
  const withOnce = { ...submitted, once: { turn_ids: [7], memory_ids: [8] } };
  act(() => result.current.onContextChange(withOnce));
  runAgent.mockRejectedValueOnce(new Error("请求被拒"));
  await act(async () => { await result.current.sendChatMessage("测试"); });
  expect(result.current.contextOptions).toEqual(withOnce);
  runAgent.mockImplementationOnce(async (_, subscriber) => {
    subscriber.onCustomEvent({ event: { name: "tuantuan.user_message", value: question } });
    subscriber.onStateSnapshotEvent({ event: { snapshot: { tuantuan: { status: "failed", userMessage: question, assistantMessage: failed } } } });
  });
  await act(async () => { await result.current.retryChatMessage(result.current.retryChatDraft!); });
  expect(runAgent.mock.calls[1][0].forwardedProps.contextOptions).toEqual(submitted);
  expect(result.current.contextOptions).toEqual({ ...options, references: [], excluded_memories: [5] });
});

it("回执前断线时通过原任务绑定的用户消息确认消费引用", async () => {
  const fetchJson = vi.fn();
  const { result } = setupRun(fetchJson);
  act(() => result.current.onContextChange(selected));
  runAgent.mockImplementationOnce(async ({ runId }) => {
    fetchJson.mockResolvedValueOnce({ run: { run_id: runId, status: "failed", user_message_id: question.id } })
      .mockResolvedValueOnce([question, failed]);
    throw new TypeError("断线");
  });
  await act(async () => { await result.current.sendChatMessage(question.content); });
  expect(result.current.contextOptions?.references).toEqual([]);
});

it("压缩重试沿用原附件和技能，复用问题且不改动下轮偏好", async () => {
  const { result } = setupRun();
  act(() => { result.current.setChatMessages(props.messages); result.current.onContextChange(selected); });
  const assistantMessage = { ...failed, id: 13, content: "完成", payload: {} };
  runAgent.mockImplementationOnce(async (_, subscriber) => subscriber.onStateSnapshotEvent({
    event: { snapshot: { tuantuan: { status: "done", userMessage: question, assistantMessage } } },
  }));
  render(<ChatComposerStatus {...props} onRetryCompact={result.current.retryCompact} />);
  fireEvent.click(screen.getByRole("button", { name: "压缩后重试" }));
  await waitFor(() => expect(result.current.chatMessages.map(item => item.id)).toEqual([11, 12, 13]));
  expect(runAgent.mock.calls[0][0].forwardedProps).toMatchObject({
    retryAssistantMessageId: 12, attachmentIds: ["doc"], skillId: null,
    contextOptions: { ...options, compact: true, retry_compact: true },
  });
  expect(result.current.contextOptions).toEqual(selected);
});
