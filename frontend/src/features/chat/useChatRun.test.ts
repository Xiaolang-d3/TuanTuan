import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSubscriber } from "@ag-ui/client";
import type { createApiClient } from "../../api/client";
import type { AgentRunResult, ChatMessage } from "./types";
import { useChatRun } from "./useChatRun";

const client = vi.hoisted(() => ({ runAgent: vi.fn(), abortRun: vi.fn(), init: vi.fn() }));
vi.mock("@ag-ui/client", () => ({
  HttpAgent: class {
    constructor(config?: unknown) {
      client.init(config);
    }
    runAgent = client.runAgent;
    abortRun = client.abortRun;
  }
}));

function setup(selectedSkillId?: string | null, webSearchEnabled = false) {
  let finish!: () => void;
  client.runAgent.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
  const currentConversationIdRef = { current: 1 as number | null };
  const setErrorMessage = vi.fn();
  const setNoticeMessage = vi.fn();
  const fetchJson = vi.fn();
  const hook = renderHook(() => useChatRun({
    apiBase: "/test-api", accessToken: "test-only-session",
    fetchJson: fetchJson as ReturnType<typeof createApiClient>,
    currentConversationId: currentConversationIdRef.current, currentConversationIdRef,
    selectedSkillId, webSearchEnabled,
    setErrorMessage, setNoticeMessage,
    refreshConversations: vi.fn().mockResolvedValue([]),
    onLibraryChanged: vi.fn().mockResolvedValue(undefined)
  }));
  return { ...hook, currentConversationIdRef, setErrorMessage, setNoticeMessage, fetchJson, finish: () => finish() };
}

function emit(name: keyof AgentSubscriber, value: Record<string, unknown>) {
  const subscriber = client.runAgent.mock.calls.at(-1)![1] as AgentSubscriber;
  const callback = subscriber[name] as (value: Record<string, unknown>) => void;
  callback(value);
}

const userMessage: ChatMessage = { id: 11, role: "user", content: "测试问题", created_at: "2026-10-10T00:00:00Z" };
const assistantMessage: ChatMessage = { id: 12, role: "assistant", content: "测试回答", created_at: "2026-10-10T00:00:01Z" };
const snapshot = { tuantuan: { status: "done", userMessage, assistantMessage } };

beforeEach(() => { client.runAgent.mockReset(); client.abortRun.mockReset(); client.init.mockReset(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("仅发送本轮用户消息给 /ag-ui，不重复上传完整历史", async () => {
  const { result } = setup();
  const history = [{ ...userMessage, id: 1 }, { ...assistantMessage, id: 2 }];
  act(() => result.current.setChatMessages(history));
  client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
  await act(() => result.current.sendChatMessage("新问题"));
  expect(result.current.chatMessages).toEqual([...history, userMessage, assistantMessage]);
  const initConfig = client.init.mock.calls[0][0] as { initialMessages: Array<{ role: string; content: string }> };
  expect(initConfig.initialMessages).toHaveLength(1);
  expect(initConfig.initialMessages[0]).toMatchObject({ role: "user", content: "新问题" });
});

it.each([undefined, null, "selected-id"])("distinguishes inherited, cleared and selected skill in the request: %s", async (selection) => {
  const { result } = setup(selection);
  client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
  await act(() => result.current.sendChatMessage("你好"));
  const forwarded = client.runAgent.mock.calls[0][0].forwardedProps;
  if (selection === undefined) expect(forwarded).not.toHaveProperty("skillId");
  else expect(forwarded).toHaveProperty("skillId", selection);
});

it("ignores a conversation refresh that becomes stale while its messages load", async () => {
  const { result, fetchJson, currentConversationIdRef } = setup();
  let resolveMessages!: (messages: ChatMessage[]) => void;
  fetchJson.mockImplementation((path: string) => path.startsWith("/chat/messages")
    ? new Promise<ChatMessage[]>(resolve => { resolveMessages = resolve; })
    : Promise.resolve({ run: null }));
  let pending!: Promise<unknown>;
  act(() => { pending = result.current.refreshChat(1, () => currentConversationIdRef.current === 1); });
  currentConversationIdRef.current = 2;
  await act(async () => { resolveMessages([userMessage, assistantMessage]); await pending; });
  expect(result.current.chatMessages).toEqual([]);
  expect(result.current.retryChatDraft).toBeNull();
});

it("用原附件重试只追加回答，保留消息顺序并阻止双击重复提交", async () => {
  const { result, finish } = setup("another-skill");
  const question: ChatMessage = { ...userMessage, payload: { attachments: [
    { id: "doc", kind: "document", parse_status: "parsed", original_filename: "简历.pdf", source_revision: "v1" },
    { id: "pic", kind: "image", parse_status: "parsed", original_filename: "截图.png", vision_status: "consented" }
  ] } };
  act(() => result.current.setChatMessages([question, assistantMessage]));
  let pending!: Promise<void[]>;
  act(() => { pending = Promise.all([1, 2].map(() => result.current.retryAttachment(question, 12))); });
  await waitFor(() => expect(client.runAgent).toHaveBeenCalledTimes(1));
  expect(client.runAgent.mock.calls[0][0].forwardedProps).toMatchObject({
    retryAssistantMessageId: 12, attachmentIds: ["doc", "pic"], visionAttachmentIds: ["pic"], skillId: null, webSearch: false
  });
  expect(result.current.chatMessages.map(item => item.role)).toEqual(["user", "assistant", "assistant"]);
  await act(async () => {
    emit("onStateSnapshotEvent", { event: { snapshot: { tuantuan: { status: "done", userMessage: question, assistantMessage: { ...assistantMessage, id: 13 } } } } });
    finish();
    await pending;
  });
  expect(result.current.chatMessages.map(item => item.id)).toEqual([11, 12, 13]);
});

describe("attachment original loading", () => {
  it("authenticates original-file reads, forwards cancellation and loads historical Word text", async () => {
    const { result, fetchJson } = setup();
    const file = new Blob(["word bytes"]);
    const fetch = vi.fn().mockResolvedValue({ ok: true, blob: async () => file });
    vi.stubGlobal("fetch", fetch);
    fetchJson.mockResolvedValue({ parsed_text: "Word 历史正文" });
    const controller = new AbortController();
    const data = await result.current.loadChatAttachment({ id: "word-id", kind: "document", original_filename: "报告.docx", parse_status: "parsed" }, controller.signal);
    expect(data).toEqual({ file, parsedText: "Word 历史正文" });
    expect(fetchJson).toHaveBeenCalledWith("/attachments/word-id", { signal: controller.signal });
    expect(fetch).toHaveBeenCalledWith("/test-api/attachments/word-id/file", expect.objectContaining({ headers: { Authorization: "Bearer test-only-session" } }));
    expect((fetch.mock.calls[0][1].signal as AbortSignal).aborted).toBe(false);
  });

  it("reports deleted files without modifying the conversation or attachments", async () => {
    const { result, fetchJson } = setup();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    await expect(result.current.loadChatAttachment({ id: "missing", kind: "document", original_filename: "notes.txt", parse_status: "parsed" })).rejects.toThrow("附件原文件不存在");
    expect(fetchJson).not.toHaveBeenCalled();
    expect(result.current.chatMessages).toEqual([]);
  });
});

describe("断线恢复", () => {
  it("发送与乐观消息保留联网范围，关闭时不继承强制检索", async () => {
    const { result, finish } = setup();
    const options = { version: 1, enabled: true, topic: "news", source_preference: "none", strategy: "required", time_range: "day", include_domains: ["example.org"] } as const;
    const send = (enabled: boolean) => result.current.sendChatMessage("查询", [], [], enabled, undefined, undefined, 1, undefined, undefined, undefined, undefined, [], { ...options, include_domains: [...options.include_domains] });
    let pending!: Promise<unknown>;
    act(() => { pending = send(true); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    expect(client.runAgent.mock.calls[0][0].forwardedProps).toMatchObject({ webSearch: true, webSearchStrategy: "required", webSearchTimeRange: "day", webSearchIncludeDomains: ["example.org"] });
    expect(result.current.chatMessages[0].payload?.web_search_options).toEqual(options);
    await act(async () => { emit("onStateSnapshotEvent", { event: { snapshot } }); finish(); await pending; });
    client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
    await act(() => send(false));
    expect(client.runAgent.mock.calls[1][0].forwardedProps.webSearch).toBe(false);
    expect(client.runAgent.mock.calls[1][0].forwardedProps).not.toHaveProperty("webSearchStrategy");
  });

  function disconnect() {
    emit("onCustomEvent", { event: { name: "tuantuan.user_message", value: userMessage } });
    emit("onTextMessageContentEvent", { event: { delta: "尚未刷新的正文" } });
    throw new TypeError("Failed to fetch");
  }

  it("断流先读原任务，重复前台和联网事件只同步一次，已完成时替换临时正文", async () => {
    const { result, fetchJson } = setup();
    client.runAgent.mockImplementationOnce(disconnect);
    fetchJson.mockRejectedValueOnce(new TypeError("offline"));
    await act(() => result.current.sendChatMessage(userMessage.content));
    expect(result.current.chatMessages.at(-1)?.content).toBe("尚未刷新的正文");
    expect(result.current.sendError).toContain("网络");
    const run_id = client.runAgent.mock.calls[0][0].runId;
    fetchJson.mockImplementation(async (path: string) => path.startsWith("/chat/") ? [userMessage, assistantMessage]
      : { run: { run_id, user_message_id: 11, status: "completed", can_resume: false } });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual(["/agent/runs/current?conversation_id=1", "/agent/runs/current?conversation_id=1", "/chat/messages?conversation_id=1&paged=1&limit=40"]);
    expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]);
    expect(result.current.retryChatDraft).toBeNull();
    expect(result.current.sendError).toBeNull();
    expect(client.runAgent).toHaveBeenCalledOnce();
  });

  it("继续执行和切回运行中会话时只保留原问题", async () => {
    const { result, fetchJson, finish } = setup();
    const run = { run_id: "resume", user_message_id: 11, status: "interrupted", can_resume: true };
    fetchJson.mockImplementation(async (path: string) => path.startsWith("/chat/") ? [userMessage] : { run });
    await act(() => result.current.refreshChat());
    const sending = result.current.retryChatMessage(result.current.retryChatDraft!);
    await waitFor(() => expect(result.current.chatMessages.at(-1)?.role).toBe("assistant"));
    expect(result.current.chatMessages.filter(m => m.role === "user")).toEqual([userMessage]);
    await act(() => result.current.refreshChat());
    expect(result.current.chatMessages.filter(m => m.role === "user")).toEqual([userMessage]);
    await act(async () => {
      emit("onStateSnapshotEvent", { event: { snapshot } });
      finish();
      await sending;
    });
    expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]);
  });

  it("刷新后追踪运行中任务，服务端中断后才允许手动续写一次", async () => {
    const { result, fetchJson } = setup();
    const run = { run_id: "original", user_message_id: 11, status: "running", can_resume: false, partial_content: "第一段" };
    fetchJson.mockImplementation(async (path: string) => path.startsWith("/chat/") ? [userMessage] : { run });
    await act(() => result.current.refreshChat());
    expect(result.current.chatMessages.at(-1)?.content).toBe("第一段");
    expect(client.runAgent).not.toHaveBeenCalled();
    run.status = "interrupted";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(result.current.retryChatDraft).toMatchObject({ reason: "interrupted", partialContent: "第一段" });
    expect(client.runAgent).not.toHaveBeenCalled();
    const draft = result.current.retryChatDraft!;
    client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
    await act(async () => { await Promise.all([result.current.retryChatMessage(draft), result.current.retryChatMessage(draft)]); });
    expect(client.runAgent).toHaveBeenCalledOnce();
    expect(client.init.mock.calls.at(-1)![0].initialMessages[0].content).toContain("第一段");
    expect(client.runAgent.mock.calls[0][0].runId).not.toBe("original");
    expect(client.runAgent.mock.calls[0][0].forwardedProps.webSearch).toBe(false);
  });

  it("未收到确认即断网时先核对任务，服务端已完成就不重发", async () => {
    const { result, fetchJson } = setup();
    client.runAgent.mockImplementationOnce(async ({ runId }: { runId: string }) => {
      fetchJson.mockResolvedValueOnce({ run: { run_id: runId, status: "completed", user_message_id: 11 } }).mockResolvedValueOnce([userMessage, assistantMessage]);
      throw new TypeError("Failed to fetch");
    });
    await act(() => result.current.sendChatMessage(userMessage.content));
    expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]);
    expect(result.current.retryChatDraft).toBeNull();
    expect(client.runAgent).toHaveBeenCalledOnce();
  });

  it("未确认的网络失败不能接管其他任务，保留同一标识供手动重试", async () => {
    const { result, fetchJson } = setup();
    fetchJson.mockResolvedValue({ run: { run_id: "foreign", status: "running" } });
    client.runAgent.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(() => result.current.sendChatMessage(userMessage.content));
    expect(fetchJson).toHaveBeenCalledExactlyOnceWith("/agent/runs/current?conversation_id=1");
    expect(result.current.sendError).toContain("网络");
    expect(result.current.retryChatDraft?.syncOnly).not.toBe(true);
    expect(result.current.retryChatDraft?.runId).toBe(client.runAgent.mock.calls[0][0].runId);
  });

  it("切回前台时挂起的流已完成，忽略迟到事件", async () => {
    const { result, fetchJson, finish } = setup();
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    const run_id = client.runAgent.mock.calls[0][0].runId;
    fetchJson.mockImplementation(async (path: string) => path.startsWith("/chat/") ? [userMessage, assistantMessage] : { run: { run_id, status: "completed", user_message_id: 11 } });
    await act(async () => {
      emit("onCustomEvent", { event: { name: "tuantuan.user_message", value: userMessage } });
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("online"));
    });
    expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]);
    expect(fetchJson).toHaveBeenCalledTimes(2);
    await act(async () => { emit("onTextMessageContentEvent", { event: { delta: "迟到" } }); finish(); await pending; });
    expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]);
    expect(result.current.retryChatDraft).toBeNull();
  });

  it("主动停止后即使流丢失也保留正文，不自动恢复", async () => {
    const { result, fetchJson, finish } = setup();
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    act(() => { emit("onTextMessageContentEvent", { event: { delta: "停止前" } }); });
    fetchJson.mockResolvedValue({ cancelled: true });
    await act(() => result.current.stopChatGeneration());
    await act(async () => { finish(); await pending; window.dispatchEvent(new Event("online")); });
    expect(result.current.chatMessages.at(-1)?.content).toBe("停止前");
    expect(result.current.retryChatDraft).toBeNull();
    expect(result.current.sendError).toContain("已停止");
    expect(fetchJson).toHaveBeenCalledOnce();
  });
});

describe("useChatRun stream reconciliation", () => {
  it("records only the first non-blank answer and its own server timing without message data", async () => {
    const { result } = setup();
    const measure = vi.fn();
    const now = vi.fn(() => 10);
    vi.stubGlobal("performance", { now, measure, clearMeasures: vi.fn() });
    client.runAgent.mockImplementationOnce(async ({ runId }: { runId: string }) => {
      const value = { run_id: runId, session_ms: 12, context_ms: 5, memory_ms: 15, retrieval_ms: null,
        parallel: [], model_request_ms: 30, first_token_ms: 60, private_text: "不要记录" };
      const emitTiming = (run_id: string) => emit("onCustomEvent", { event: { name: "tuantuan.first_token_timing", value: { ...value, run_id } } });
      emitTiming("foreign");
      emit("onCustomEvent", { event: { name: "tuantuan.first_token_timing", value: null } });
      emit("onCustomEvent", { event: { name: "tuantuan.first_token_timing", value: { ...value, parallel: ["不要记录"] } } });
      emit("onTextMessageContentEvent", { event: { delta: "  " } });
      expect(measure).not.toHaveBeenCalled();
      emitTiming(runId);
      now.mockReturnValue(110);
      emit("onTextMessageContentEvent", { event: { delta: "测试回答" } });
      now.mockReturnValue(120);
      emit("onTextMessageContentEvent", { event: { delta: "后续" } });
      emit("onStateSnapshotEvent", { event: { snapshot } });
    });
    await act(() => result.current.sendChatMessage("测试问题"));
    expect(measure).toHaveBeenCalledExactlyOnceWith("tuantuan.first-text", {
      start: 10, end: 110, detail: expect.objectContaining({
        run_id: client.runAgent.mock.calls[0][0].runId, session_ms: 12, retrieval_ms: null, model_to_text_ms: 30
      })
    });
    expect(JSON.stringify(measure.mock.calls)).not.toMatch(/不要记录|测试回答|测试问题/);
  });
  it("keeps the latest progress when stale or foreign snapshots arrive", async () => {
    const { result, finish } = setup("imagegen");
    let sending!: Promise<unknown>;
    act(() => { sending = result.current.sendChatMessage("画一张夏日海报"); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    const { runId } = client.runAgent.mock.calls[0][0];
    const progress = { version: 1, run_id: runId, stage: "reviewing", revision: 4, message: "正在视觉检查" };
    act(() => {
      for (const value of [progress, { ...progress, revision: 2, message: "正在生成" }, { ...progress, run_id: "other", revision: 7 }]) {
        emit("onCustomEvent", { event: { name: "tuantuan.progress", value } });
      }
    });
    expect(result.current.chatMessages.at(-1)?.payload?.agent?.progress).toEqual(progress);
    await act(async () => {
      emit("onStateSnapshotEvent", { event: { snapshot } });
      finish();
      await sending;
    });
    expect(result.current.chatMessages.at(-1)).toEqual(assistantMessage);
  });
  it("keeps all search options and the run ID after a failed stream, including a server-bound provider", async () => {
    const { result, fetchJson } = setup();
    const saved: ChatMessage = { ...userMessage, payload: { attachments: [{ id: "doc-1", kind: "document", original_filename: "a.pdf", parse_status: "parsed" }], web_search_options: { version: 1, enabled: true, topic: "finance", source_preference: "technical", provider: "tavily", strategy: "required", time_range: "month", include_domains: ["example.org"] } } };
    client.runAgent.mockImplementationOnce(async ({ runId }) => {
      fetchJson.mockResolvedValueOnce({ run: { run_id: runId, user_message_id: 11, status: "interrupted", can_resume: true } }).mockResolvedValueOnce([saved]);
      emit("onCustomEvent", { event: { name: "tuantuan.user_message", value: saved } });
      throw new Error("连接中断");
    });
    await act(() => result.current.sendChatMessage(userMessage.content, ["doc-1"], [], true, "finance", "technical"));
    const original = client.runAgent.mock.calls[0][0];
    expect(original.forwardedProps).toMatchObject({ webSearch: true, webSearchTopic: "finance", webSearchSourcePreference: "technical" });
    expect(original.forwardedProps).not.toHaveProperty("webSearchMode");
    const draft = result.current.retryChatDraft!;
    expect(draft).toMatchObject({ attachmentIds: ["doc-1"], webSearch: true, webSearchTopic: "finance", webSearchSourcePreference: "technical", webSearchProvider: "tavily", runId: original.runId });
    expect(fetchJson.mock.calls).toEqual([["/agent/runs/current?conversation_id=1"], ["/chat/messages?conversation_id=1&paged=1&limit=40"]]);
    fetchJson.mockClear();
    client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
    await act(() => result.current.retryChatMessage(draft));
    expect(client.runAgent.mock.calls[1][0]).toMatchObject({ runId: original.runId, forwardedProps: { webSearch: true, webSearchTopic: "finance", webSearchSourcePreference: "technical", webSearchProvider: "tavily", webSearchStrategy: "required", webSearchTimeRange: "month", webSearchIncludeDomains: ["example.org"] } });
    expect(fetchJson).not.toHaveBeenCalled(); // Same-run replay may return stored results without using the current service.
  });

  it("uses the current setting when an unacknowledged retry might create a turn", async () => {
    const { result } = setup();
    client.runAgent.mockImplementationOnce(async () => { throw new Error("未收到服务端响应"); });
    await act(() => result.current.sendChatMessage(userMessage.content, [], [], true));
    const draft = result.current.retryChatDraft!;
    expect(draft).toMatchObject({ webSearch: true });
    expect(draft.runAcknowledged).toBeUndefined();
    client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
    await act(() => result.current.retryChatMessage(draft));
    expect(client.runAgent.mock.calls[1][0]).toMatchObject({ runId: draft.runId, forwardedProps: { webSearch: false } });
  });

  it("does not inherit search consent for a new waiting-task reply", async () => {
    const { result } = setup();
    const pendingUser: ChatMessage = { ...userMessage, payload: { web_search_options: { version: 1, enabled: true, topic: "news", source_preference: "technical", provider: "tavily" } } };
    const pendingAssistant: ChatMessage = { ...assistantMessage, payload: { agent: { provider: "test", platform: "local", rounds: 1, status: "waiting_user", events: [] } } };
    act(() => result.current.setChatMessages([pendingUser, pendingAssistant]));
    client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
    await act(() => result.current.sendChatMessage("继续查最新发布"));
    expect(client.runAgent.mock.calls[0][0].forwardedProps).toHaveProperty("webSearch", false);
    expect(client.runAgent.mock.calls[0][0].forwardedProps).not.toHaveProperty("webSearchTopic");
  });

  it("honors an explicit search disable and auto choice in a new clarification run", async () => {
    const { result } = setup();
    const pendingUser: ChatMessage = { ...userMessage, payload: { web_search_options: { version: 1, enabled: true, topic: "news", source_preference: "technical", provider: "tavily" } } };
    const pendingAssistant: ChatMessage = { ...assistantMessage, payload: { agent: { provider: "test", platform: "local", rounds: 1, status: "waiting_user", events: [] } } };
    act(() => result.current.setChatMessages([pendingUser, pendingAssistant]));
    client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
    await act(() => result.current.sendChatMessage("只整理已有资料", [], [], false, "auto", "none"));
    expect(client.runAgent.mock.calls[0][0].forwardedProps).toMatchObject({ webSearch: false, webSearchTopic: "auto", webSearchSourcePreference: "none" });
    expect(client.runAgent.mock.calls[0][0].runId).toBeTruthy();
  });

  it("checks the saved provider before deleting messages for regeneration", async () => {
    const { result, fetchJson } = setup(undefined, true);
    const original: ChatMessage = { ...userMessage, payload: { web_search_options: { version: 1, enabled: true, topic: "news", source_preference: "none", provider: "tavily" } } };
    act(() => result.current.setChatMessages([original, assistantMessage]));
    fetchJson.mockResolvedValue({ web_research: { enabled: true, provider: "agent_search", supported_topics: ["auto", "general", "news"], supports_technical_preference: false } });
    await act(() => result.current.regenerateChatMessage(original.id));
    expect(result.current.chatMessages).toEqual([original, assistantMessage]);
    expect(fetchJson).toHaveBeenCalledOnce();
    expect(fetchJson).toHaveBeenCalledWith("/agent/capabilities");
    expect(client.runAgent).not.toHaveBeenCalled();
    expect(result.current.sendError).toContain("历史消息已保留");
    expect(result.current.chatBusy).toBe(false);
  });

  it("keeps the edited text available to retry if generation fails after rewinding", async () => {
    const { result, fetchJson } = setup();
    const removed = [userMessage, assistantMessage];
    act(() => result.current.setChatMessages(removed));
    fetchJson.mockImplementation(async (path: string) => {
      if (path.includes("/tail?")) return { messages: removed, previous_title: "原标题" };
      if (path.startsWith("/chat/messages?")) return [];
      return { run: null };
    });
    client.runAgent.mockRejectedValueOnce(new Error("连接中断"));
    await act(() => result.current.editChatMessage(userMessage.id, "新的问题"));
    expect(fetchJson).toHaveBeenCalledWith(`/chat/messages/${userMessage.id}/tail?conversation_id=1`, { method: "DELETE" });
    expect(client.runAgent).toHaveBeenCalledOnce();
    expect(result.current.retryChatDraft?.content).toBe("新的问题");
  });

  it("validates capability support before editing a historical search turn", async () => {
    const { result, fetchJson } = setup(undefined, true);
    const original: ChatMessage = { ...userMessage, payload: { web_search_options: { version: 1, enabled: true, topic: "news", source_preference: "technical", provider: "agent_search" } } };
    act(() => result.current.setChatMessages([original, assistantMessage]));
    fetchJson.mockResolvedValue({ web_research: { enabled: true, provider: "agent_search", supported_topics: ["auto", "general", "news"], supports_technical_preference: false } });
    await act(() => result.current.editChatMessage(original.id, "新的问题"));
    expect(result.current.chatMessages).toEqual([original, assistantMessage]);
    expect(fetchJson).toHaveBeenCalledOnce();
    expect(client.runAgent).not.toHaveBeenCalled();
    expect(result.current.sendError).toContain("不支持优先技术资料");
    expect(result.current.chatBusy).toBe(false);
  });

  it("preserves the historical search options for edit and sends provider only as an expected binding", async () => {
    const { result, fetchJson } = setup(undefined, true);
    const original: ChatMessage = { ...userMessage, payload: { attachments: [{ id: "old-doc", kind: "document", original_filename: "old.pdf", parse_status: "parsed" }], web_search_options: { version: 1, enabled: true, topic: "finance", source_preference: "technical", provider: "tavily" } } };
    act(() => result.current.setChatMessages([original, assistantMessage]));
    fetchJson.mockImplementation(async (path: string) => path === "/agent/capabilities" ? { web_research: { enabled: true, provider: "tavily", supported_topics: ["auto", "general", "news", "finance"], supports_technical_preference: true } } : path.startsWith("/chat/messages?") ? [] : { run: null });
    client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
    await act(() => result.current.editChatMessage(original.id, "新的金融问题"));
    expect(fetchJson.mock.calls[0][0]).toBe("/agent/capabilities");
    expect(fetchJson.mock.calls[1]).toEqual([`/chat/messages/${original.id}/tail?conversation_id=1`, { method: "DELETE" }]);
    expect(client.runAgent.mock.calls[0][0].forwardedProps).toMatchObject({ attachmentIds: [], webSearch: true, webSearchTopic: "finance", webSearchSourcePreference: "technical", webSearchProvider: "tavily" });
  });

  it("locks duplicate regeneration clicks while the provider preflight is pending", async () => {
    const { result, fetchJson } = setup(undefined, true);
    const original: ChatMessage = { ...userMessage, payload: { web_search_options: { version: 1, enabled: true, topic: "news", source_preference: "none", provider: "tavily" } } };
    act(() => result.current.setChatMessages([original, assistantMessage]));
    let confirm!: (value: unknown) => void;
    const pendingCapabilities = new Promise((resolve) => { confirm = resolve; });
    fetchJson.mockImplementation(async (path: string) => path === "/agent/capabilities" ? pendingCapabilities : path.startsWith("/chat/messages?") ? [] : { run: null });
    client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
    let first!: Promise<void>;
    act(() => { first = result.current.regenerateChatMessage(original.id); });
    await act(() => result.current.regenerateChatMessage(original.id));
    expect(fetchJson).toHaveBeenCalledOnce();
    await act(async () => { confirm({ web_research: { enabled: true, provider: "tavily", supported_topics: ["auto", "general", "news", "finance"], supports_technical_preference: true } }); await first; });
    expect(fetchJson.mock.calls.filter(([path]) => String(path).includes("/tail?"))).toHaveLength(1);
    expect(client.runAgent).toHaveBeenCalledOnce();
  });

  it("creates one assistant placeholder immediately and uses server timing before any token", async () => {
    const { result, finish } = setup();
    let pending!: Promise<void | false>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    expect(result.current.chatMessages.map((message) => message.role)).toEqual(["user", "assistant"]);
    const placeholder = result.current.chatMessages[1];
    expect(placeholder.content).toBe("");
    expect(placeholder.payload?.agent?.started_at).toBeUndefined();
    expect(placeholder.payload?.agent?.duration_ms).toBeUndefined();
    const runId = client.runAgent.mock.calls[0][0].runId as string;
    const startedAt = "2026-10-11T00:00:00.125+00:00";
    const timedAnswer: ChatMessage = { ...assistantMessage, payload: { agent: {
      provider: "test", platform: "local", rounds: 1, status: "done", events: [],
      started_at: startedAt, completed_at: "2026-10-11T00:06:29.125+00:00", duration_ms: 389000,
    } } };
    act(() => {
      emit("onCustomEvent", { event: { name: "tuantuan.user_message", value: userMessage } });
      emit("onCustomEvent", { event: { name: "tuantuan.run_timing", value: { run_id: runId, started_at: startedAt } } });
      emit("onCustomEvent", { event: { name: "tuantuan.user_message", value: userMessage } });
    });
    expect(result.current.chatMessages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(result.current.chatMessages[1].id).toBe(placeholder.id);
    expect(result.current.chatMessages[1].payload?.agent?.started_at).toBe(startedAt);
    act(() => {
      emit("onStateSnapshotEvent", { event: { snapshot: { tuantuan: { status: "done", userMessage, assistantMessage: timedAnswer } } } });
      emit("onCustomEvent", { event: { name: "tuantuan.run_timing", value: { run_id: runId, started_at: "2026-10-11T01:00:00Z" } } });
    });
    expect(result.current.chatMessages).toEqual([userMessage, timedAnswer]);
    expect(result.current.chatMessages[1].payload?.agent?.duration_ms).toBe(389000);
    await act(async () => { finish(); await pending; });
  });

  it("ignores malformed or unrelated timing metadata without inventing a duration", async () => {
    const { result, finish } = setup();
    let pending!: Promise<void | false>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    const runId = client.runAgent.mock.calls[0][0].runId as string;
    act(() => {
      emit("onCustomEvent", { event: { name: "tuantuan.run_timing", value: { run_id: "other-run", started_at: "2026-10-11T00:00:00Z" } } });
      emit("onCustomEvent", { event: { name: "tuantuan.run_timing", value: { run_id: runId, started_at: "invalid" } } });
    });
    expect(result.current.chatMessages[1].payload?.agent?.started_at).toBeUndefined();
    expect(result.current.chatMessages[1].payload?.agent?.duration_ms).toBeUndefined();
    await act(async () => { emit("onStateSnapshotEvent", { event: { snapshot } }); finish(); await pending; });
  });

  it("keeps the first appearance order when later completion events update earlier activities", async () => {
    const { result, finish } = setup();
    let pending!: Promise<void | false>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    act(() => {
      for (const event of [
        { tool_call_id: "first", tool_name: "read_library", status: "running", message: "读取资料" },
        { tool_call_id: "second", tool_name: "search_public_web", status: "running", message: "搜索网页" },
        { tool_call_id: "first", tool_name: "read_library", status: "done", message: "资料已读取" },
      ]) emit("onCustomEvent", { event: { name: "tuantuan.agent_event", value: { ...event, round: 1 } } });
    });
    const events = result.current.chatMessages[1].payload?.agent?.events;
    expect(events?.map((event) => event.tool_call_id)).toEqual(["first", "second"]);
    expect(events?.[0]).toMatchObject({ status: "done", message: "资料已读取" });
    await act(async () => { emit("onStateSnapshotEvent", { event: { snapshot } }); finish(); await pending; });
  });

  it("merges standard reasoning and the matching Tuantuan event into one activity", async () => {
    const { result, finish } = setup();
    let pending!: Promise<void | false>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    act(() => {
      emit("onReasoningMessageStartEvent", { event: { messageId: "reasoning:think-1" } });
      emit("onReasoningMessageContentEvent", { event: { messageId: "reasoning:think-1", delta: "检查资料" }, reasoningMessageBuffer: "" });
      emit("onReasoningMessageEndEvent", { event: { messageId: "reasoning:think-1" }, reasoningMessageBuffer: "检查资料" });
      emit("onCustomEvent", { event: { name: "tuantuan.agent_event", value: {
        round: 1, tool_call_id: "think-1", tool_name: "agent_thinking", status: "done", message: "检查资料", data: { route: "library_qa" }
      } } });
    });
    const events = result.current.chatMessages.find((message) => message.role === "assistant")?.payload?.agent?.events;
    expect(events).toEqual([expect.objectContaining({ tool_call_id: "think-1", message: "检查资料", round: 1, data: { route: "library_qa" } })]);
    await act(async () => { emit("onStateSnapshotEvent", { event: { snapshot } }); finish(); await pending; });
  });

  it("keeps one final answer when snapshots repeat and late stream events arrive", async () => {
    const { result, finish } = setup();
    let pending!: Promise<void | false>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    act(() => {
      emit("onCustomEvent", { event: { name: "tuantuan.user_message", value: userMessage } });
      emit("onTextMessageStartEvent", { event: { messageId: "answer-1" } });
      emit("onTextMessageContentEvent", { event: { messageId: "answer-1", delta: assistantMessage.content } });
      emit("onStateSnapshotEvent", { event: { snapshot } });
      emit("onStateSnapshotEvent", { event: { snapshot } });
      emit("onTextMessageContentEvent", { event: { messageId: "answer-1", delta: assistantMessage.content } });
      emit("onReasoningMessageStartEvent", { event: { messageId: "reasoning:late" } });
      emit("onCustomEvent", { event: { name: "tuantuan.user_message", value: userMessage } });
    });
    expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]);
    await act(async () => { finish(); await pending; });
  });

  it("ignores events from a conversation that the user has left", async () => {
    const { result, currentConversationIdRef, finish } = setup();
    let pending!: Promise<void | false>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    act(() => { currentConversationIdRef.current = 2; result.current.setChatMessages([]); });
    act(() => {
      emit("onTextMessageContentEvent", { event: { messageId: "answer-1", delta: assistantMessage.content } });
      emit("onReasoningMessageStartEvent", { event: { messageId: "reasoning:stale" } });
      emit("onStateSnapshotEvent", { event: { snapshot } });
    });
    expect(result.current.chatMessages).toEqual([]);
    await act(async () => { finish(); await pending; });
  });

  it("reports a failed send through the retained-draft prompt without a duplicate global error", async () => {
    const { result, setErrorMessage } = setup();
    client.runAgent.mockRejectedValueOnce(new Error("HTTP 500: Internal Server Error"));
    await act(() => result.current.sendChatMessage(userMessage.content));
    expect(result.current.sendError).toBe("HTTP 500: Internal Server Error");
    expect(result.current.modelUnavailable).toBeNull();
    expect(result.current.retryChatDraft?.content).toBe(userMessage.content);
    expect(setErrorMessage.mock.calls.filter(([message]) => message)).toEqual([]);
  });

  it("preserves an unpersisted RunError and same-run replay without a model outage warning", async () => {
    const { result } = setup();
    client.runAgent.mockImplementationOnce(async () => emit("onRunErrorEvent", { event: { message: "请求被拒绝" } }));
    await act(() => result.current.sendChatMessage(userMessage.content));
    expect(result.current.sendError).toBe("请求被拒绝");
    expect(result.current.modelUnavailable).toBeNull();
    expect(result.current.retryChatDraft?.runId).toBe(client.runAgent.mock.calls[0][0].runId);
    expect(result.current.retryChatDraft?.content).toBe(userMessage.content);
  });

  it("accepts a persisted terminal answer after an earlier RunError without keeping a stale warning", async () => {
    const { result } = setup();
    client.runAgent.mockImplementationOnce(async () => {
      emit("onRunErrorEvent", { event: { message: "短暂错误" } });
      emit("onStateSnapshotEvent", { event: { snapshot } });
    });
    await act(() => result.current.sendChatMessage(userMessage.content));
    expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]);
    expect(result.current.sendError).toBeNull();
    expect(result.current.retryChatDraft).toBeNull();
  });

  it("keeps cancellation in the persisted answer without a duplicate global notice", async () => {
    const { result, setNoticeMessage } = setup();
    const cancelledMessage: ChatMessage = { ...assistantMessage, payload: { agent: {
      provider: "test", platform: "local", rounds: 1, status: "cancelled", events: [],
      started_at: "2026-10-11T00:00:00.000+00:00", duration_ms: 1500,
    } } };
    client.runAgent.mockImplementationOnce(async () => {
      emit("onCustomEvent", { event: { name: "tuantuan.cancelled", value: {} } });
      emit("onStateSnapshotEvent", { event: { snapshot: { tuantuan: {
        status: "cancelled", userMessage, assistantMessage: cancelledMessage,
      } } } });
    });
    await act(() => result.current.sendChatMessage(userMessage.content));
    expect(result.current.chatMessages).toEqual([userMessage, cancelledMessage]);
    expect(result.current.chatMessages[1].payload?.agent?.status).toBe("cancelled");
    expect(setNoticeMessage.mock.calls.filter(([message]) => message)).toEqual([]);
  });

  it.each(["model_service_error", "image_generation_not_executed", "image_generation_unsupported"])("keeps a persisted failed turn without a duplicate composer error (%s)", async (code) => {
    const { result, setErrorMessage } = setup();
    const failedMessage: ChatMessage = { ...assistantMessage, payload: { agent: {
      provider: "test", platform: "local", rounds: 1, status: "failed", events: [],
      error: { code, message: "服务暂时不可用", retryable: true }
    } } };
    client.runAgent.mockImplementationOnce(async () => {
      emit("onStateSnapshotEvent", { event: { snapshot: { tuantuan: { status: "failed", userMessage, assistantMessage: failedMessage } } } });
      emit("onRunErrorEvent", { event: { message: "服务暂时不可用" } });
      throw new Error("服务暂时不可用");
    });
    await act(() => result.current.sendChatMessage(userMessage.content));
    expect(result.current.chatMessages).toEqual([userMessage, failedMessage]);
    expect(result.current.retryChatDraft).toBeNull();
    expect(result.current.modelUnavailable).toBeNull();
    expect(result.current.sendError).toBeNull();
    expect(setErrorMessage.mock.calls.filter(([message]) => message)).toEqual([]);
  });
});

it("records the resolved binding when an enabled turn needs retry", async () => {
  const { result } = setup(undefined, true);
  client.runAgent.mockImplementationOnce(async () => {
    const forwarded = client.runAgent.mock.calls[0][0].forwardedProps;
    expect(forwarded).toHaveProperty("webSearch", true);
    emit("onCustomEvent", { event: { name: "tuantuan.user_message", value: { ...userMessage, payload: { web_search_options: { version: 1, enabled: true, topic: "auto", source_preference: "none", provider: "tavily" } } } } });
    throw new Error("stream failed");
  });
  await act(() => result.current.sendChatMessage("查一下最新消息"));
  expect(result.current.retryChatDraft).toMatchObject({ webSearch: true, webSearchTopic: "auto", webSearchSourcePreference: "none", webSearchProvider: "tavily" });
});

it("preserves current and legacy plan risks in streamed events and the final snapshot", async () => {
  const risks = [
    "read_only", "derived_analysis", "local_pending_write", "confirmed_local_write",
    "external_read", "analysis", "local_write", "user_input"
  ] as const;
  const plan: NonNullable<AgentRunResult["plan"]> = {
    goal: "test", route: "test", requires_confirmation: false,
    steps: risks.map((risk, index) => ({
      id: `step-${index}`, title: "step", tool_name: "tool", risk, status: "pending"
    }))
  };
  const event = {
    round: 1, tool_call_id: "plan", tool_name: "agent_planner", status: "done",
    message: "planned", data: { plan }
  };
  const finalMessage: ChatMessage = { ...assistantMessage, payload: { agent: {
    provider: "test", platform: "local", rounds: 1, status: "done", events: [event], plan
  } } };
  const { result, finish } = setup();
  let pending!: Promise<void | false>;
  act(() => { pending = result.current.sendChatMessage(userMessage.content); });
  await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
  act(() => emit("onCustomEvent", { event: { name: "tuantuan.agent_event", value: event } }));
  expect(result.current.chatMessages[1].payload?.agent?.events[0].data?.plan).toEqual(plan);

  act(() => emit("onStateSnapshotEvent", { event: { snapshot: { tuantuan: {
    status: "done", userMessage, assistantMessage: finalMessage
  } } } }));
  expect(result.current.chatMessages[1].payload?.agent?.plan?.steps.map((step) => step.risk)).toEqual(risks);
  await act(async () => { finish(); await pending; });
});

describe("useChatRun rAF delta batching", () => {
  it("adapts to slow frames, pauses while hidden and catches up on return", async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let next = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++next, callback);
      return next;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    const step = (time: number) => act(() => {
      for (const [id, cb] of [...frames]) {
        frames.delete(id);
        cb(time);
      }
    });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const { result, finish } = setup();
    act(() => { void result.current.sendChatMessage("测试"); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    const messages = result.current.chatMessages;
    const text = "🌈".repeat(1803);
    act(() => emit("onTextMessageContentEvent", { event: { delta: text } }));
    step(16);
    const first = result.current.chatMessages[1].content;
    expect(first.length).toBeGreaterThan(0);
    expect(first.length % 2).toBe(0);
    step(80);
    expect(result.current.chatMessages[1].content.length).toBeGreaterThan(2 * first.length);
    hidden.mockReturnValue(true);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    act(() => emit("onTextMessageContentEvent", { event: { delta: "后台" } }));
    expect(frames.size).toBe(0);
    hidden.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    hidden.mockRestore();
    expect(result.current.chatMessages).toBe(messages);
    expect(messages[1].content).toBe(text + "后台");
    expect(frames.size).toBe(0);
    await act(async () => { emit("onStateSnapshotEvent", { event: { snapshot } }); finish(); });
  });

  it.each([100, 1000, 5000])("keeps %i history entries in one array during a 10k answer", async count => {
    const request = vi.fn<(callback: FrameRequestCallback) => number>().mockReturnValue(1);
    vi.stubGlobal("requestAnimationFrame", request);
    const { result, finish } = setup();
    act(() => result.current.setChatMessages(Array.from({ length: count }, (_, i) => ({ ...userMessage, id: i + 10 }))));
    act(() => { void result.current.sendChatMessage("测试"); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    const messages = result.current.chatMessages;
    expect(messages).toHaveLength(count + 2);
    const paragraph = "字".repeat(98) + "\n\n";
    for (let i = 0; i < 1000; i++) {
      const delta = paragraph.slice(i % 10 * 10, i % 10 * 10 + 10);
      act(() => {
        emit("onTextMessageContentEvent", { event: { delta } });
        request.mock.calls[i][0]((i + 1) * 16);
      });
      expect(result.current.chatMessages).toBe(messages);
    }
    expect(messages.at(-1)?.content).toBe(paragraph.repeat(100));
    await act(async () => { emit("onStateSnapshotEvent", { event: { snapshot } }); finish(); });
  });

  it("首字不等待上一帧思考，网络空档后的大段文字仍分帧展示", async () => {
    const request = vi.fn<(callback: FrameRequestCallback) => number>().mockReturnValue(1);
    vi.stubGlobal("requestAnimationFrame", request);
    const { result, finish } = setup();
    act(() => { void result.current.sendChatMessage("测试"); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    act(() => {
      emit("onReasoningMessageContentEvent", { event: { messageId: "reasoning:think", delta: "分析" }, reasoningMessageBuffer: "" });
      request.mock.calls[0][0](16);
      emit("onTextMessageContentEvent", { event: { delta: "答" } });
      request.mock.calls[1][0](24);
    });
    expect(result.current.chatMessages[1].content).toBe("答");
    const delta = "测试文本".repeat(150);
    act(() => {
      emit("onTextMessageContentEvent", { event: { delta } });
      request.mock.calls[2][0](524);
    });
    const first = result.current.chatMessages[1].content;
    expect(first.length).toBeGreaterThan(1);
    expect(first.length).toBeLessThan(delta.length);
    act(() => request.mock.calls[3][0](650));
    expect(result.current.chatMessages[1].content).toBe("答" + delta);
    await act(async () => { emit("onStateSnapshotEvent", { event: { snapshot } }); finish(); });
  });

  it("publishes the full burst on the first frame with reduced motion", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const request = vi.fn<(callback: FrameRequestCallback) => number>().mockReturnValue(1);
    vi.stubGlobal("requestAnimationFrame", request);
    const { result, finish } = setup();
    act(() => { void result.current.sendChatMessage("测试"); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    const delta = "减少动态效果".repeat(1000);
    act(() => emit("onTextMessageContentEvent", { event: { delta } }));
    act(() => request.mock.calls[0][0](16));
    expect(result.current.chatMessages[1].content).toBe(delta);
    expect(request).toHaveBeenCalledOnce();
    await act(async () => { emit("onStateSnapshotEvent", { event: { snapshot } }); finish(); });
  });

  it("keeps a background run alive across conversation switches, allows concurrent sends, and tracks unread completion", async () => {
    const runs: Array<{ subscriber: AgentSubscriber; finish: () => void }> = [];
    const { result, currentConversationIdRef, rerender } = setup();
    client.runAgent.mockImplementation((_input: unknown, subscriber: AgentSubscriber) => new Promise<void>((resolve) => {
      runs.push({ subscriber, finish: resolve });
    }));
    let pending1!: Promise<void | false>;
    act(() => { pending1 = result.current.sendChatMessage("会话1问题"); });
    await waitFor(() => expect(runs).toHaveLength(1));
    act(() => {
      runs[0].subscriber.onTextMessageContentEvent?.({ event: { messageId: "a1", delta: "后台正文" } } as never);
    });
    expect(result.current.conversationRunStatuses[1]).toBe("running");

    currentConversationIdRef.current = 2;
    rerender();
    act(() => result.current.setChatMessages([]));
    expect(result.current.chatBusy).toBe(false);
    expect(result.current.conversationRunStatuses[1]).toBe("running");
    expect(client.abortRun).not.toHaveBeenCalled();

    const user2: ChatMessage = { id: 21, role: "user", content: "会话2问题", created_at: "2026-10-10T00:01:00Z" };
    const assistant2: ChatMessage = { id: 22, role: "assistant", content: "会话2回答", created_at: "2026-10-10T00:01:01Z" };
    let pending2!: Promise<void | false>;
    act(() => { pending2 = result.current.sendChatMessage(user2.content); });
    await waitFor(() => expect(runs).toHaveLength(2));
    expect(result.current.conversationRunStatuses).toEqual({ 1: "running", 2: "running" });

    await act(async () => {
      runs[1].subscriber.onStateSnapshotEvent?.({ event: { snapshot: { tuantuan: { status: "done", userMessage: user2, assistantMessage: assistant2 } } } } as never);
      runs[1].finish();
      await pending2;
    });
    expect(result.current.chatMessages).toEqual([user2, assistant2]);
    expect(result.current.conversationRunStatuses).toEqual({ 1: "running" });

    await act(async () => {
      runs[0].subscriber.onStateSnapshotEvent?.({ event: { snapshot } } as never);
      runs[0].finish();
      await pending1;
    });
    expect(result.current.chatMessages).toEqual([user2, assistant2]);
    expect(result.current.conversationRunStatuses).toEqual({ 1: "unread" });

    currentConversationIdRef.current = 1;
    rerender();
    expect(result.current.conversationRunStatuses).toEqual({});
  });

  it("merges a live background stream into history when returning to a running conversation", async () => {
    let finish1!: () => void;
    let subscriber1!: AgentSubscriber;
    client.runAgent.mockImplementationOnce((_input: unknown, subscriber: AgentSubscriber) => new Promise<void>((resolve) => {
      subscriber1 = subscriber;
      finish1 = resolve;
    }));
    const { result, currentConversationIdRef, fetchJson, rerender } = setup();
    let pending!: Promise<void | false>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());
    act(() => {
      subscriber1.onCustomEvent?.({ event: { name: "tuantuan.user_message", value: userMessage } } as never);
      subscriber1.onTextMessageContentEvent?.({ event: { messageId: "a1", delta: "进行中内容" } } as never);
    });

    currentConversationIdRef.current = 2;
    rerender();
    act(() => result.current.setChatMessages([]));

    fetchJson.mockImplementation((path: string) => Promise.resolve(
      path.startsWith("/chat/messages") ? [userMessage] : { run: null }
    ));
    currentConversationIdRef.current = 1;
    rerender();
    await act(() => result.current.refreshChat(1));
    expect(result.current.chatBusy).toBe(true);
    expect(result.current.chatMessages.map((item) => ({ role: item.role, content: item.content }))).toEqual([
      { role: "user", content: userMessage.content },
      { role: "assistant", content: "进行中内容" }
    ]);

    await act(async () => {
      subscriber1.onStateSnapshotEvent?.({ event: { snapshot } } as never);
      finish1();
      await pending;
    });
  });

  it("coalesces multiple text and reasoning deltas into a single rAF update", async () => {
    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    const requestAnimationFrameMock = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    const cancelAnimationFrameMock = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", requestAnimationFrameMock);
    vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrameMock);

    const { result, finish } = setup();
    let pending!: Promise<void | false>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());

    act(() => {
      emit("onReasoningMessageStartEvent", { event: { messageId: "reasoning:think-1" } });
      emit("onTextMessageStartEvent", { event: { messageId: "answer-1" } });
    });
    requestAnimationFrameMock.mockClear();
    const original = result.current;

    act(() => {
      emit("onTextMessageContentEvent", { event: { messageId: "answer-1", delta: "第一段" } });
      emit("onTextMessageContentEvent", { event: { messageId: "answer-1", delta: "第二段" } });
      emit("onReasoningMessageContentEvent", { event: { messageId: "reasoning:think-1", delta: "思考A" }, reasoningMessageBuffer: "" });
      emit("onReasoningMessageContentEvent", { event: { messageId: "reasoning:think-1", delta: "思考B" }, reasoningMessageBuffer: "思考A" });
    });

    expect(requestAnimationFrameMock).toHaveBeenCalledTimes(1);
    expect(result.current.chatMessages[1].content).toBe("");
    expect(result.current.chatMessages[1].payload?.agent?.events[0].message).toBe("");

    act(() => {
      for (const [id, cb] of [...rafCallbacks.entries()]) {
        rafCallbacks.delete(id);
        cb(16);
      }
    });

    expect(result.current).toBe(original);
    expect(result.current.chatMessages[1].content).toBe("第一段第二段");
    expect(result.current.chatMessages[1].payload?.agent?.events[0]).toMatchObject({
      tool_call_id: "think-1",
      status: "running",
      message: "思考A思考B"
    });

    await act(async () => { emit("onStateSnapshotEvent", { event: { snapshot } }); finish(); await pending; });
  });

  it("clears stale text deltas on TextMessageStart and prevents rAF from reverting ended reasoning", async () => {
    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    }));
    const cancelAnimationFrameMock = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });
    vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrameMock);

    const { result, finish } = setup();
    let pending!: Promise<void | false>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());

    act(() => {
      emit("onReasoningMessageStartEvent", { event: { messageId: "reasoning:think-1" } });
      emit("onTextMessageContentEvent", { event: { messageId: "answer-1", delta: "陈旧片段" } });
      emit("onTextMessageStartEvent", { event: { messageId: "answer-2" } });
      emit("onTextMessageContentEvent", { event: { messageId: "answer-2", delta: "新正文" } });
      emit("onReasoningMessageContentEvent", { event: { messageId: "reasoning:think-1", delta: "思考中" }, reasoningMessageBuffer: "" });
      emit("onReasoningMessageEndEvent", { event: { messageId: "reasoning:think-1" }, reasoningMessageBuffer: "思考完成" });
    });

    expect(result.current.chatMessages[1].payload?.agent?.events[0]).toMatchObject({
      tool_call_id: "think-1",
      status: "done",
      message: "思考完成"
    });

    act(() => {
      for (const [id, cb] of [...rafCallbacks.entries()]) {
        rafCallbacks.delete(id);
        cb(16);
      }
    });

    expect(result.current.chatMessages[1].content).toBe("新正文");
    expect(result.current.chatMessages[1].payload?.agent?.events[0]).toMatchObject({
      tool_call_id: "think-1",
      status: "done",
      message: "思考完成"
    });

    await act(async () => { emit("onStateSnapshotEvent", { event: { snapshot } }); finish(); await pending; });
  });

  it("cancels pending rAF on terminal snapshot and on unmount", async () => {
    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    }));
    const cancelAnimationFrameMock = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });
    vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrameMock);

    const { result, unmount, finish } = setup();
    let pending!: Promise<void | false>;
    act(() => { pending = result.current.sendChatMessage(userMessage.content); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledOnce());

    act(() => {
      emit("onTextMessageContentEvent", { event: { messageId: "answer-1", delta: "未刷新片段" } });
    });
    expect(rafCallbacks.size).toBe(1);

    await act(async () => {
      emit("onStateSnapshotEvent", { event: { snapshot } });
      finish();
      await pending;
    });
    expect(cancelAnimationFrameMock).toHaveBeenCalled();
    expect(rafCallbacks.size).toBe(0);
    expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]);

    // Verify unmount cancels any newly scheduled rAF callback.
    let pendingSecond!: Promise<void | false>;
    act(() => { pendingSecond = result.current.sendChatMessage("第二轮"); });
    await waitFor(() => expect(client.runAgent).toHaveBeenCalledTimes(2));
    act(() => {
      emit("onTextMessageContentEvent", { event: { messageId: "answer-2", delta: "卸载前片段" } });
    });
    expect(rafCallbacks.size).toBe(1);
    unmount();
    expect(rafCallbacks.size).toBe(0);
    await act(async () => { finish(); await pendingSecond; });
  });
});

it("下一轮请求携带当前会话的上下文选择", async () => {
  const { result } = setup();
  const options = { pause_memory: true, compact: true, excluded_turns: [11], excluded_attachments: ["file-a"] };
  act(() => result.current.onContextChange(options));
  client.runAgent.mockImplementationOnce(async () => emit("onStateSnapshotEvent", { event: { snapshot } }));
  await act(() => result.current.sendChatMessage("继续"));
  expect(client.runAgent.mock.calls[0][0].forwardedProps.contextOptions).toEqual(options);
});

it("loads paged chat history with cursor pagination and resets on conversation switch", async () => {
  const olderMsg: ChatMessage = { id: 9, role: "user", content: "更早的问题", created_at: "2026-10-09T00:00:00Z" };
  const olderReply: ChatMessage = { id: 10, role: "assistant", content: "更早的回答", created_at: "2026-10-09T00:00:01Z" };
  const { result, fetchJson, currentConversationIdRef, rerender } = setup();

  fetchJson.mockImplementation(async (path: string) => {
    if (path === "/agent/runs/current?conversation_id=1") return { run: null };
    if (path === "/chat/messages?conversation_id=1&paged=1&limit=40") {
      return { messages: [userMessage, assistantMessage], has_more: true, next_before_id: 11, remaining_count: 2 };
    }
    if (path === "/chat/messages?conversation_id=1&paged=1&limit=40&before_id=11") {
      return { messages: [olderMsg, userMessage, olderReply], has_more: false, next_before_id: null, remaining_count: 0 };
    }
    return { run: null };
  });

  await act(() => result.current.refreshChat(1));
  expect(result.current.olderMessageCount).toBe(2);
  expect(result.current.chatMessages.map((item) => item.id)).toEqual([11, 12]);

  await act(() => result.current.loadOlderMessages());
  expect(result.current.olderMessageCount).toBe(0);
  expect(result.current.chatMessages.map((item) => item.id)).toEqual([9, 10, 11, 12]);

  currentConversationIdRef.current = 2;
  rerender();
  expect(result.current.olderMessageCount).toBe(0);
});

it("sends auto_parse=true on attachment upload and skips /parse when already parsed", async () => {
  const { result, fetchJson } = setup();
  const parsedDoc = { id: "doc-auto", kind: "document" as const, original_filename: "notes.txt", parse_status: "parsed" as const };
  fetchJson.mockResolvedValueOnce(parsedDoc);
  const onParsing = vi.fn();

  const file = new File(["正文"], "notes.txt", { type: "text/plain" });
  const uploaded = await act(() => result.current.uploadChatAttachment(file, undefined, onParsing));
  expect(uploaded).toEqual(parsedDoc);
  expect(fetchJson).toHaveBeenCalledTimes(1);
  const [url, init] = fetchJson.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("/attachments");
  expect((init.body as FormData).get("auto_parse")).toBe("true");
  expect((init.body as FormData).get("parse_mode")).toBe("fast");
  expect(onParsing).not.toHaveBeenCalled();

  const pendingDoc = { id: "doc-legacy", kind: "document" as const, original_filename: "legacy.txt", parse_status: "pending" as const };
  const parsedLegacy = { ...pendingDoc, parse_status: "parsed" as const };
  fetchJson.mockResolvedValueOnce(pendingDoc).mockResolvedValueOnce(parsedLegacy);
  const uploadedLegacy = await act(() => result.current.uploadChatAttachment(file, undefined, onParsing));
  expect(uploadedLegacy).toEqual(parsedLegacy);
  expect(onParsing).toHaveBeenCalledOnce();
  expect(fetchJson).toHaveBeenCalledWith("/attachments/doc-legacy/parse", expect.objectContaining({ method: "POST" }));
});

it("reconnects to /agent/runs/{runId}/events when refreshChat finds a running task", async () => {
  const { result, fetchJson } = setup();
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const sseBody = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  const fetchMock = vi.fn().mockResolvedValue(new Response(sseBody, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  }));
  vi.stubGlobal("fetch", fetchMock);

  fetchJson.mockImplementation(async (path: string) => {
    if (path.startsWith("/agent/runs/current")) {
      return { run: { run_id: "live-run-1", user_message_id: 11, status: "running", can_resume: false, partial_content: "" } };
    }
    return { messages: [userMessage], has_more: false, next_before_id: null, remaining_count: 0 };
  });

  await act(() => result.current.refreshChat(1));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/test-api/agent/runs/live-run-1/events?after_seq=0",
    expect.objectContaining({ method: "GET" }),
  ));
  await waitFor(() => expect(result.current.chatBusy).toBe(true));

  await act(async () => {
    controller.enqueue(encoder.encode(`id: 2\ndata: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "a", delta: "重连增量" })}\n\n`));
    controller.enqueue(encoder.encode(`id: 3\ndata: ${JSON.stringify({ type: "STATE_SNAPSHOT", snapshot })}\n\n`));
    controller.close();
  });

  await waitFor(() => expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]));
  expect(result.current.chatBusy).toBe(false);
  expect(result.current.sendError).toBeNull();
});

it("loads all remaining history on loadAllOlderMessages and resets olderMessageCount", async () => {
  const olderMsg: ChatMessage = { id: 9, role: "user", content: "更早的问题", created_at: "2026-10-09T00:00:00Z" };
  const olderReply: ChatMessage = { id: 10, role: "assistant", content: "更早的回答", created_at: "2026-10-09T00:00:01Z" };
  const { result, fetchJson } = setup();

  fetchJson.mockImplementation(async (path: string) => {
    if (path === "/agent/runs/current?conversation_id=1") return { run: null };
    if (path === "/chat/messages?conversation_id=1&paged=1&limit=40") {
      return { messages: [userMessage, assistantMessage], has_more: true, next_before_id: 11, remaining_count: 2 };
    }
    if (path === "/chat/messages?conversation_id=1") {
      return [olderMsg, olderReply, userMessage, assistantMessage];
    }
    return { run: null };
  });

  await act(() => result.current.refreshChat(1));
  expect(result.current.olderMessageCount).toBe(2);

  await act(() => result.current.loadAllOlderMessages());
  expect(result.current.olderMessageCount).toBe(0);
  expect(result.current.chatMessages.map((item) => item.id)).toEqual([9, 10, 11, 12]);
});

it("renders cached messages immediately while revalidating in background and supports around_id jump", async () => {
  const { result, fetchJson } = setup();
  let resolveSecond!: (value: unknown) => void;

  fetchJson.mockImplementation(async (path: string) => {
    if (path === "/agent/runs/current?conversation_id=1") return { run: null };
    if (path === "/chat/messages?conversation_id=1&paged=1&limit=40") {
      if (fetchJson.mock.calls.filter(([p]) => p === "/chat/messages?conversation_id=1&paged=1&limit=40").length === 1) {
        return { messages: [userMessage, assistantMessage], has_more: false, next_before_id: null, remaining_count: 0 };
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    }
    if (path === "/chat/messages?conversation_id=1&paged=1&limit=40&around_id=5") {
      const targetMsg: ChatMessage = { id: 5, role: "user", content: "历史命中消息", created_at: "2026-10-01T00:00:00Z" };
      return { messages: [targetMsg, userMessage, assistantMessage], has_more: true, next_before_id: 5, remaining_count: 4 };
    }
    return { run: null };
  });

  await act(() => result.current.refreshChat(1));
  expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]);

  // Clear local state as App does on switch, then refreshChat(1) applies cached messages synchronously before fetch settles.
  act(() => result.current.setChatMessages([]));
  let pendingRefresh!: Promise<unknown>;
  act(() => {
    pendingRefresh = result.current.refreshChat(1);
  });
  expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]);

  const updatedReply: ChatMessage = { ...assistantMessage, content: "后台校验后的更新内容" };
  await act(async () => {
    resolveSecond({ messages: [userMessage, updatedReply], has_more: false, next_before_id: null, remaining_count: 0 });
    await pendingRefresh;
  });
  expect(result.current.chatMessages).toEqual([userMessage, updatedReply]);

  await act(() => result.current.loadMessagesAround(1, 5));
  expect(result.current.olderMessageCount).toBe(4);
  expect(result.current.chatMessages[0].id).toBe(5);
});

it("reconnects via /agent/runs/{runId}/events after mid-stream disconnect without wiping seeded text", async () => {
  const { result, fetchJson } = setup();
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const sseBody = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  const fetchMock = vi.fn().mockResolvedValue(new Response(sseBody, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  }));
  vi.stubGlobal("fetch", fetchMock);

  client.runAgent.mockImplementationOnce(async () => {
    emit("onCustomEvent", { event: { name: "tuantuan.user_message", value: userMessage } });
    emit("onTextMessageContentEvent", { event: { delta: "已生成前段" } });
    throw new TypeError("Failed to fetch");
  });
  fetchJson.mockImplementation(async (path: string) => {
    if (path.startsWith("/agent/runs/current")) {
      const runId = client.runAgent.mock.calls[0][0].runId;
      return { run: { run_id: runId, user_message_id: 11, status: "running", can_resume: false, partial_content: "" } };
    }
    return { messages: [userMessage], has_more: false, next_before_id: null, remaining_count: 0 };
  });

  await act(() => result.current.sendChatMessage(userMessage.content));
  const runId = client.runAgent.mock.calls[0][0].runId;

  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    `/test-api/agent/runs/${runId}/events?after_seq=0`,
    expect.objectContaining({ method: "GET" }),
  ));
  await waitFor(() => expect(result.current.chatBusy).toBe(true));

  await act(async () => {
    controller.enqueue(encoder.encode(`id: 3\ndata: ${JSON.stringify({ type: "TEXT_MESSAGE_START", messageId: `${runId}:assistant:0`, role: "assistant" })}\n\n`));
    controller.enqueue(encoder.encode(`id: 4\ndata: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: `${runId}:assistant:0`, delta: "续接后段" })}\n\n`));
  });
  await waitFor(() => expect(result.current.chatMessages.at(-1)?.content).toBe("续接后段"));

  await act(async () => {
    controller.enqueue(encoder.encode(`id: 5\ndata: ${JSON.stringify({ type: "STATE_SNAPSHOT", snapshot })}\n\n`));
    controller.close();
  });
  await waitFor(() => expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]));
  expect(result.current.chatBusy).toBe(false);
});

it("preserves seeded partial text across after_seq > 0 resume even if TEXT_MESSAGE_START arrives", async () => {
  const { result, fetchJson } = setup();
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const sseBody = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  const fetchMock = vi.fn().mockResolvedValue(new Response(sseBody, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  }));
  const initFetch = client.init.getMockImplementation();
  client.runAgent.mockImplementationOnce(async ({ runId }: { runId: string }) => {
    const fetchFn = (client.init.mock.calls[0][0] as { fetch: typeof fetch }).fetch;
    const seqBody = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode("id: 2\ndata: {}\n\n"));
        ctrl.close();
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(seqBody, { status: 200 }));
    const res = await fetchFn("/test-api/ag-ui", {});
    const reader = res.body!.getReader();
    while (!(await reader.read()).done) { /* drain */ }
    fetchMock.mockResolvedValueOnce(new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } }));
    emit("onCustomEvent", { event: { name: "tuantuan.user_message", value: userMessage } });
    emit("onTextMessageContentEvent", { event: { delta: "已生成前段" } });
    void runId;
    throw new TypeError("Failed to fetch");
  });
  vi.stubGlobal("fetch", fetchMock);
  fetchJson.mockImplementation(async (path: string) => {
    if (path.startsWith("/agent/runs/current")) {
      const runId = client.runAgent.mock.calls[0][0].runId;
      return { run: { run_id: runId, user_message_id: 11, status: "running", can_resume: false, partial_content: "" } };
    }
    return { messages: [userMessage], has_more: false, next_before_id: null, remaining_count: 0 };
  });

  await act(() => result.current.sendChatMessage(userMessage.content));
  const runId = client.runAgent.mock.calls[0][0].runId;
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    `/test-api/agent/runs/${runId}/events?after_seq=2`,
    expect.objectContaining({ method: "GET" }),
  ));
  await waitFor(() => expect(result.current.chatMessages.at(-1)?.content).toBe("已生成前段"));

  await act(async () => {
    controller.enqueue(encoder.encode(`id: 3\ndata: ${JSON.stringify({ type: "TEXT_MESSAGE_START", messageId: `${runId}:assistant:0`, role: "assistant" })}\n\n`));
    controller.enqueue(encoder.encode(`id: 4\ndata: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: `${runId}:assistant:0`, delta: "+续接后段" })}\n\n`));
  });
  await waitFor(() => expect(result.current.chatMessages.at(-1)?.content).toBe("已生成前段+续接后段"));

  await act(async () => {
    controller.enqueue(encoder.encode(`id: 5\ndata: ${JSON.stringify({ type: "STATE_SNAPSHOT", snapshot })}\n\n`));
    controller.close();
  });
  await waitFor(() => expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]));
  if (initFetch) client.init.mockImplementation(initFetch);
});

it("replays from after_seq=0 when attaching without seeded partial content", async () => {
  const { result, fetchJson } = setup();
  const encoder = new TextEncoder();
  const sseBody = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode(`id: 2\ndata: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "a", delta: "完整重放" })}\n\n`));
      ctrl.enqueue(encoder.encode(`id: 3\ndata: ${JSON.stringify({ type: "STATE_SNAPSHOT", snapshot })}\n\n`));
      ctrl.close();
    },
  });
  const fetchMock = vi.fn().mockResolvedValue(new Response(sseBody, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  }));
  vi.stubGlobal("fetch", fetchMock);
  fetchJson.mockImplementation(async (path: string) => {
    if (path.startsWith("/agent/runs/current")) {
      return { run: { run_id: "bg-run-1", user_message_id: 11, status: "running", can_resume: false, partial_content: "" } };
    }
    return { messages: [userMessage], has_more: false, next_before_id: null, remaining_count: 0 };
  });

  await act(() => result.current.refreshChat(1));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/test-api/agent/runs/bg-run-1/events?after_seq=0",
    expect.objectContaining({ method: "GET" }),
  ));
  await waitFor(() => expect(result.current.chatMessages).toEqual([userMessage, assistantMessage]));
});
