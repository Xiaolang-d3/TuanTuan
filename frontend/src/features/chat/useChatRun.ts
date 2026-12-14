import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSubscriber, HttpAgent as HttpAgentType } from "@ag-ui/client";
import { createApiClient, fetchWithTimeout } from "../../api/client";
import { sessionHeaders } from "../../api/sessionHeaders";
import { createClientId } from "../../api/clientId";
import { interruptedRunRetryDraft, type DurableAgentRunSummary } from "../../durable-agent-run";
import { useContextPreferences } from "./useContextPreferences";
import type { AgentRunResult, ChatAttachment, ChatMessage, ChatRetryDraft, RunProgress, WebSearchOptions, WebSearchSourcePreference, WebSearchTopic } from "../../features/chat/types";
import { webSearchOptionsFromMessage, webSearchConfigurationIssue } from "./webSearchOptions";
import { chatAttachmentKind } from "./attachment-formats";
import { startFirstTextTiming } from "./first-text-timing";
import type { AgentCapabilities } from "../../types";
import type { RefObject } from "react";
import { createAssistantStream } from "./assistantStream";

function mergeAgentEvent(
  agent: AgentRunResult,
  agentEvent: AgentRunResult["events"][number],
): AgentRunResult {
  const existing = agent.events.find((item) => item.tool_call_id === agentEvent.tool_call_id);
  const incomingGeneric = !agentEvent.message.trim()
    || /^(?:正在执行(?:\s+\S+)?)$/i.test(agentEvent.message.trim());
  const keepExistingMessage = Boolean(
    existing?.message
    && incomingGeneric
    && existing.message.trim() !== agentEvent.message.trim()
  );
  const merged = {
    ...existing,
    ...agentEvent,
    message: keepExistingMessage ? existing!.message : agentEvent.message,
    data: { ...existing?.data, ...agentEvent.data }
  };
  const events = existing
    ? agent.events.map((item) => item.tool_call_id === agentEvent.tool_call_id ? merged : item)
    : [...agent.events, merged];
  return { ...agent, events };
}


type Options = { contextScope?: string; apiBase: string; accessToken: string; fetchJson: ReturnType<typeof createApiClient>; currentConversationId: number | null; currentConversationIdRef: RefObject<number | null>; modelProfileId?: string | null; preserveSendErrorOnConversationChange?: boolean; setErrorMessage: (message: string) => void; setNoticeMessage: (message: string) => void; refreshConversations: () => Promise<unknown>; onLibraryChanged: () => Promise<void> };

/** 管理当前会话的历史记录、流式发送、重试及取消操作。 */
export function useChatRun({ contextScope, apiBase, accessToken, fetchJson, currentConversationId, currentConversationIdRef, modelProfileId, selectedSkillId, webSearchEnabled = false, webSearchOptions, preserveSendErrorOnConversationChange = false, setErrorMessage, setNoticeMessage, refreshConversations, onLibraryChanged }: Options & { selectedSkillId?: string | null; webSearchEnabled?: boolean; webSearchOptions?: WebSearchOptions }) {
  const contextPreferences = useContextPreferences(contextScope, currentConversationId);
  const { contextOptions, onContextChange } = contextPreferences;
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);

  const [chatBusy, setChatBusy] = useState(false);

  const [modelUnavailable, setModelUnavailable] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);

  const [retryChatDraft, setRetryChatDraft] = useState<ChatRetryDraft | null>(null);

  const chatAgentRef = useRef<HttpAgentType | null>(null);

  const [taskCancelBusy, setTaskCancelBusy] = useState(false);

  const [chatAttachmentBusy, setChatAttachmentBusy] = useState(false);
  const sendingRef = useRef(false);
  const stoppedAgent = useRef<HttpAgentType | null>(null);
  const [tracking, setTracking] = useState<string>();
  const recovery = useRef<{ runId: string; partial?: ChatMessage; draft?: ChatRetryDraft; syncing?: boolean; acknowledge?: () => void } | null>(null);
  const refreshRevision = useRef(0);
  const foregroundSync = useRef<(() => void) | null>(null);
  const setErrorMessageRef = useRef(setErrorMessage);
  setErrorMessageRef.current = setErrorMessage;
  const setNoticeMessageRef = useRef(setNoticeMessage);
  setNoticeMessageRef.current = setNoticeMessage;
  const refreshConversationsRef = useRef(refreshConversations);
  refreshConversationsRef.current = refreshConversations;
  const pendingTextDeltaRef = useRef("");
  const pendingReasoningRef = useRef(new Map<string, { round: number; message: string }>());
  const rafIdRef = useRef<number | null>(null);
  const activeStream = useRef<ReturnType<typeof createAssistantStream> | null>(null);
  const lastFrame = useRef<{ time: number; backlog: boolean } | null>(null);

  function flushPendingDeltas(apply = false, frameTime?: number) {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    const stream = activeStream.current;
    if (!apply || !stream) {
      pendingTextDeltaRef.current = "";
      pendingReasoningRef.current.clear();
      lastFrame.current = null;
      return;
    }
    const pending = pendingTextDeltaRef.current;
    // 首段正文不受上一帧思考进度的节流影响。仅在仍有积压时按慢帧追赶，排除网络空档。
    const previous = lastFrame.current;
    const elapsed = frameTime === undefined || !previous ? 16 : frameTime - previous.time;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!reduced && elapsed < 14 && pending.length < 1024 && (!pending || stream.text.get().trimStart())) return;
    const budget = previous?.backlog ? elapsed : Math.min(16, elapsed);
    const end = Math.max(48, Math.ceil(pending.length * budget / 96));
    const count = frameTime === undefined || reduced ? pending.length
      : end + (/[\uD800-\uDBFF]/.test(pending[end - 1]) ? 1 : 0);
    lastFrame.current = frameTime === undefined ? null : { time: frameTime, backlog: pending.length > count };
    pendingTextDeltaRef.current = pending.slice(count);
    if (pending) stream.text.publish(stream.text.get() + pending.slice(0, count));
    let agent = stream.agent.get();
    for (const [toolCallId, entry] of pendingReasoningRef.current) {
      agent = mergeAgentEvent(agent, {
        ...entry, tool_call_id: toolCallId, tool_name: "agent_thinking", status: "running"
      });
    }
    pendingReasoningRef.current.clear();
    stream.agent.publish(agent);
  }

  useEffect(() => {
    setTracking(undefined);
    const onVisibilityChange = () => {
      if (!activeStream.current || currentConversationId !== currentConversationIdRef.current) return;
      if (!document.hidden) return flushPendingDeltas(true);
      if (rafIdRef.current !== null) window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    };
    const syncVisible = () => { if (!document.hidden) foregroundSync.current?.(); };
    window.addEventListener("online", syncVisible);
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("visibilitychange", syncVisible);
    return () => {
      window.removeEventListener("online", syncVisible);
      document.removeEventListener("visibilitychange", syncVisible);
      foregroundSync.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      refreshRevision.current++;
      recovery.current = null;
      flushPendingDeltas(false);
      activeStream.current = null;
    };
  }, [currentConversationId, currentConversationIdRef]);

  useEffect(() => {
    if (!preserveSendErrorOnConversationChange) setSendError(null);
  }, [currentConversationId, preserveSendErrorOnConversationChange]);

  const refreshChat = useCallback(async (conversationId = currentConversationId, shouldApply?: () => boolean,
    live?: { runId: string; partial: ChatMessage; acknowledge: () => void; finish: () => void }) => {
    if (!conversationId) return;
    const revision = ++refreshRevision.current;
    const pending = live ?? recovery.current;
    const current = () => revision === refreshRevision.current && conversationId === currentConversationIdRef.current
      && (live || !activeStream.current) && (!shouldApply || shouldApply());
    const readRun = () => fetchJson<{ run: DurableAgentRunSummary | null }>(`/agent/runs/current?conversation_id=${conversationId}`);
    const readMessages = () => fetchJson<ChatMessage[]>(`/chat/messages?conversation_id=${conversationId}`);
    // 断流后先核对原任务。运行期间只读状态，避免反复下载整段历史。
    const [response, history] = await Promise.all([readRun(), pending ? undefined : readMessages()]);
    const run = response.run;
    if (pending && !current()) return;
    if (pending && run?.run_id !== pending.runId) {
      if (live) return;
      setTracking(undefined);
      const draft = recovery.current?.draft;
      if (draft && !draft.runAcknowledged && !pending.partial) {
        recovery.current = null;
        setRetryChatDraft(draft);
        setSendError("网络连接中断，未确认发送结果。可手动重试。");
        return;
      }
      setSendError("未找到原任务，已保留当前内容。请刷新对话核对状态。");
      return;
    }
    // 回执前断线，只有原运行已绑定用户消息时才算发送成功。
    if (pending && run?.user_message_id) pending.acknowledge?.();
    const stopped = run?.status === "cancelled" || run?.cancel_requested;
    const running = run && !stopped && (run.status === "running" || run.status === "queued");
    if (pending && running) {
      if (!live) {
        setTracking(pending.runId);
        setSendError("原任务仍在运行，正在同步状态。");
      }
      return;
    }
    const messages = history ?? await readMessages();
    if (!current()) return messages;
    const user = messages.at(-1);
    if (live && run?.status === "completed" && user?.role !== "assistant") return;
    live?.finish();
    const bound = user?.role === "user" && user.id === run?.user_message_id;
    const saved = run?.partial_content;
    const local = pending?.partial?.content.trim() ? pending.partial : undefined;
    const partial = bound && (running || run?.status === "interrupted" || stopped)
      ? saved?.trim() && (!local || saved.length > local.content.length)
        ? { id: -user.id, role: "assistant" as const, content: saved, created_at: user.created_at }
        : local
      : undefined;
    setChatMessages(partial ? [...messages, partial] : messages);
    if (running && run) {
      recovery.current = { runId: run.run_id, partial };
      setTracking(run.run_id);
      setSendError("原任务仍在运行，正在同步状态。");
      setRetryChatDraft(null);
      return messages;
    }
    recovery.current = null;
    setTracking(undefined);
    const draft = interruptedRunRetryDraft(run && partial ? { ...run, partial_content: partial.content } : run, messages);
    if (pending || draft || stopped || run?.status === "interrupted") {
      setRetryChatDraft(draft);
      setSendError(stopped && bound ? "已停止生成。" : !draft && bound && run?.status === "interrupted" ? "服务端中断，暂无可恢复的内容。" : null);
      return messages;
    }
    setRetryChatDraft(previous => previous?.reason === "interrupted" ? null : previous);
    return messages;
  }, [currentConversationId, currentConversationIdRef, fetchJson]);

  const syncRun = useCallback(async () => {
    const pending = recovery.current;
    if (!pending || pending.syncing) return;
    pending.syncing = true;
    try {
      await refreshChat(currentConversationIdRef.current);
    } catch {
      if (recovery.current !== pending) return;
      setSendError("网络连接中断，恢复连接后将同步原任务。");
      if (pending.draft) setRetryChatDraft({ ...pending.draft, syncOnly: true });
    } finally {
      pending.syncing = false;
    }
  }, [currentConversationIdRef, refreshChat]);

  useEffect(() => {
    if (!tracking) return;
    const sync = () => { if (!document.hidden) void syncRun(); };
    const timer = window.setInterval(sync, 3000);
    window.addEventListener("online", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("online", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [tracking, syncRun]);

  async function uploadChatAttachment(file: File, signal?: AbortSignal, onParsing?: () => void): Promise<ChatAttachment> {
    if (!currentConversationId) throw new Error("请先选择一个对话");
    const kind = chatAttachmentKind(file.name);
    if (!kind) throw new Error("仅支持图片（PNG、JPG、WEBP）或文档（PDF、DOCX、TXT、MD）");
    // 并发队列自行维护每个文件的状态，避免某个请求结束时提前解锁发送。
    if (!signal) setChatAttachmentBusy(true);
    setErrorMessage("");
    let uploadedAttachmentId = "";
    try {
      const uploadForm = new FormData();
      uploadForm.append("conversation_id", String(currentConversationId));
      uploadForm.append("kind", kind);
      uploadForm.append("file", file);
      const attachment = await fetchJson<ChatAttachment>("/attachments", { method: "POST", body: uploadForm, signal });
      uploadedAttachmentId = attachment.id;
      signal?.throwIfAborted();
      onParsing?.();
      const parseForm = new FormData();
      parseForm.append("mode", "fast");
      const parsed = await fetchJson<ChatAttachment>(`/attachments/${attachment.id}/parse`, { method: "POST", body: parseForm, signal });
      signal?.throwIfAborted();
      if (parsed.parse_status !== "parsed") throw new Error("附件解析失败，请重试。");
      setNoticeMessage(kind === "document" ? "文档已添加" : "图片已添加");
      return parsed;
    } catch (error) {
      if (uploadedAttachmentId) {
        void fetchJson(`/attachments/${uploadedAttachmentId}`, { method: "DELETE" }).catch(() => undefined);
      }
      if (signal) throw error;
      const message = error instanceof Error ? error.message : "附件上传或解析失败";
      setErrorMessage(message);
      throw new Error(message);
    } finally {
      if (!signal) setChatAttachmentBusy(false);
    }
  }

  async function removeChatAttachment(attachmentId: string) {
    await fetchJson(`/attachments/${attachmentId}`, { method: "DELETE" });
    setNoticeMessage("附件已移除");
  }

  const loadChatAttachment = useCallback(async (attachment: ChatAttachment, signal?: AbortSignal): Promise<{ file: Blob; parsedText?: string }> => {
    let parsedText = attachment.parsed_text;
    if (/\.docx$/i.test(attachment.original_filename) && parsedText === undefined) {
      const details = await fetchJson<ChatAttachment>(`/attachments/${encodeURIComponent(attachment.id)}`, { signal });
      parsedText = details.parsed_text;
    }
    const response = await fetchWithTimeout(`${apiBase}/${attachment.origin === "generated" ? "chat-assets" : "attachments"}/${encodeURIComponent(attachment.id)}/file`, {
      headers: sessionHeaders(apiBase, accessToken),
      signal
    });
    if (!response.ok) throw new Error(response.status === 404 ? "附件原文件不存在，可能已被移除" : "附件读取失败，请重试");
    return { file: await response.blob(), parsedText };
  }, [apiBase, accessToken, fetchJson]);

  async function sendChatMessage(...args: Parameters<typeof executeChatMessage>) {
    if (sendingRef.current || chatBusy) return false;
    sendingRef.current = true;
    setChatBusy(true);
    try { return await executeChatMessage(...args); }
    finally {
      sendingRef.current = false;
      setChatBusy(false);
    }
  }

  async function executeChatMessage(
    contentOverride: string,
    attachmentIds: string[] = [],
    visionAttachmentIds: string[] = [],
    webSearchOverride?: boolean,
    webSearchTopicOverride?: WebSearchTopic,
    webSearchSourcePreferenceOverride?: WebSearchSourcePreference,
    conversationIdOverride?: number,
    runIdOverride?: string,
    rewindMessageId?: number,
    modelProfileIdOverride?: string | null,
    expectedWebSearchProvider?: string,
    historyOverride?: ChatMessage[],
    webSearchOptionsOverride?: WebSearchOptions,
    attachmentRetry?: ChatRetryDraft["attachmentRetry"],
  ) {
    const submittedAt = performance.now();
    const content = contentOverride.trim();
    const targetConversationId = conversationIdOverride ?? currentConversationId;
    const selectedModelProfileId = modelProfileIdOverride === undefined ? modelProfileId ?? null : modelProfileIdOverride;
    if (!content || chatBusy || !targetConversationId) return;
    // Consent is explicit on new turns. On a confirmed reconnect the caller
    // supplies the original run's consent and the server enforces its binding.
    let webSearch = webSearchOverride ?? webSearchEnabled;
    const settings = webSearchOptionsOverride ?? (runIdOverride ? undefined : webSearchOptions);
    let searchOptions = webSearch && settings?.enabled ? settings : undefined;
    let webSearchTopic = webSearchTopicOverride ?? searchOptions?.topic;
    let webSearchSourcePreference = webSearchSourcePreferenceOverride ?? searchOptions?.source_preference;
    setModelUnavailable(null);
    setSendError(null);
    let boundSearchProvider = expectedWebSearchProvider;
    let runAcknowledged = false;
    if (webSearch && expectedWebSearchProvider && !runIdOverride) {
      try {
        const capabilities = await fetchJson<AgentCapabilities>("/agent/capabilities");
        const search = capabilities.web_research;
        if (!search || search.provider !== expectedWebSearchProvider) throw new Error("搜索服务与原任务不同。历史消息已保留，请按当前服务重新发送新消息。");
        const issue = webSearchConfigurationIssue({ ...searchOptions, version: 1, enabled: true, topic: webSearchTopic ?? "auto", source_preference: webSearchSourcePreference ?? "none" }, search);
        if (issue) throw new Error(issue);
      } catch (error) {
        setSendError(error instanceof Error ? error.message : "无法核对原任务的搜索服务");
        setRetryChatDraft({ content, modelProfileId: selectedModelProfileId, attachmentIds, visionAttachmentIds, webSearch, webSearchTopic, webSearchSourcePreference,
          attachmentRetry, webSearchOptions: searchOptions, webSearchProvider: expectedWebSearchProvider, ...(runIdOverride ? { runId: runIdOverride } : {}), ...(rewindMessageId !== undefined ? { rewindMessageId } : {}), reason: "send_failed" });
        return false;
      }
    }
    // Validate the saved search binding before editing/retrying removes history.
    if (rewindMessageId !== undefined) await rewindChatToUserMessage(rewindMessageId);
    const { HttpAgent } = await import("@ag-ui/client");
    const conversationId = targetConversationId;
    const executionRunId = runIdOverride ?? createClientId();
    const selectedContext = currentConversationId === conversationId ? contextOptions : undefined;
    // 仅本轮标记由本机消费，服务端只接收已合并的排除列表。
    const { once: _once, ...wireContext } = selectedContext ?? {};
    const requestContext = attachmentRetry?.compact
      ? { ...wireContext, compact: true, auto_compact: true, retry_compact: true }
      : selectedContext && wireContext;
    // 服务端确认收到新问题才消耗本轮选择，重放历史请求不消耗下一轮引用。
    function acknowledgeMessage() {
      if (runAcknowledged) return;
      runAcknowledged = true;
      if (selectedContext && !attachmentRetry && !(runIdOverride && (retryChatDraft?.runAcknowledged || retryChatDraft?.reason === "interrupted"))) {
        contextPreferences.consumeOnce();
      }
    }
    refreshRevision.current++;
    recovery.current = null;
    setTracking(undefined);
    stoppedAgent.current = null;
    const timing = startFirstTextTiming(submittedAt, executionRunId);
    flushPendingDeltas(false);
    activeStream.current = null;
    chatAgentRef.current?.abortRun();
    const optimisticId = -Date.now();
    const optimisticAssistantId = optimisticId - 1;
    const optimisticMessage: ChatMessage = {
      id: optimisticId,
      role: "user",
      content,
      created_at: new Date().toISOString(),
      payload: { web_search: webSearch, web_search_topic: webSearchTopic, web_search_source_preference: webSearchSourcePreference,
        web_search_options: { ...searchOptions, version: 1, enabled: webSearch, topic: webSearchTopic ?? "auto", source_preference: webSearchSourcePreference ?? "none" } }
    };
    setChatBusy(true);
    setRetryChatDraft(null);
    setErrorMessage("");
    setNoticeMessage("");
    const stream = createAssistantStream(optimisticAssistantId, optimisticMessage.created_at);
    const optimisticAssistant = stream.message;
    setChatMessages(current => attachmentRetry ? [...current, optimisticAssistant] : [...(historyOverride ?? current), optimisticMessage, optimisticAssistant]);
    timing.attach(optimisticAssistant);
    let terminalReceived = false;
    let streamError: string | null = null;
    const isCurrentRun = () => activeStream.current === stream && chatAgentRef.current === agent && currentConversationIdRef.current === conversationId;
    const acceptsStreamEvents = () => !terminalReceived && isCurrentRun();

    const scheduleDeltaFlush = () => {
      if (document.hidden || rafIdRef.current !== null) return;
      rafIdRef.current = window.requestAnimationFrame(time => {
        if (!acceptsStreamEvents()) return;
        rafIdRef.current = null;
        flushPendingDeltas(true, time);
        if (pendingTextDeltaRef.current || pendingReasoningRef.current.size) scheduleDeltaFlush();
      });
    };

    const updateAgentEvent = (agentEvent: AgentRunResult["events"][number]) => {
      if (!acceptsStreamEvents()) return;
      // Clear any buffered reasoning delta for this tool_call_id so a pending rAF cannot overwrite a newer/terminal state.
      pendingReasoningRef.current.delete(agentEvent.tool_call_id);
      if (!pendingTextDeltaRef.current && pendingReasoningRef.current.size === 0 && rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      const next = mergeAgentEvent(stream.agent.get(), agentEvent);
      stream.agent.publish(next);
      if (agentEvent.tool_name !== "agent_thinking") stream.activity.publish(next);
    };

    const handleTerminal = (snapshot: {
      tuantuan: {
        status: "done" | "failed" | "cancelled" | "waiting_user";
        userMessage: ChatMessage;
        assistantMessage: ChatMessage;
      };
    }) => {
      if (terminalReceived) return;
      terminalReceived = true;
      if (!isCurrentRun()) return;
      flushPendingDeltas(false);
      activeStream.current = null;
      acknowledgeMessage();
      const { userMessage, assistantMessage } = snapshot.tuantuan;
      if (snapshot.tuantuan.status === "done" || snapshot.tuantuan.status === "waiting_user") {
        timing.receive(assistantMessage.content);
        timing.attach(assistantMessage);
      }
      if (currentConversationIdRef.current === conversationId) {
        // 同一问题可以有多次尝试，保留提问和旧失败记录的顺序。
        setChatMessages(current => attachmentRetry ? [
          ...current.filter(item => item.id !== optimisticAssistantId && item.id !== assistantMessage.id),
          assistantMessage
        ] : [
          ...current.filter((message) => ![
            optimisticId,
            optimisticAssistantId,
            userMessage.id,
            assistantMessage.id
          ].includes(message.id)),
          userMessage,
          assistantMessage
        ]);
      }
      if (assistantMessage.payload?.agent?.events.some((event) =>
        event.tool_name === "propose_library_knowledge" && event.status === "done"
      )) {
        void onLibraryChanged().catch((error: unknown) => {
          setErrorMessage(error instanceof Error ? error.message : "资料库刷新失败");
        });
      }
      // A persisted terminal answer owns its error and retry action. A failed
      // image/search operation does not mean the chat model is unavailable.
      setModelUnavailable(null);
      setSendError(null);
      setRetryChatDraft(null);
    };

    const agent = new HttpAgent({
      url: `${apiBase}/ag-ui`,
      fetch: (url, requestInit) => {
        timing.sending();
        return fetchWithTimeout(url, requestInit, 600_000);
      },
      headers: sessionHeaders(apiBase, accessToken),
      agentId: "tuantuan",
      threadId: String(conversationId),
      initialMessages: [
        // 重试由服务端按原消息恢复历史，只发送一次问题，避免夹带失败回答。
        ...(attachmentRetry ? [] : historyOverride ?? chatMessages).map((message) => ({
          id: String(message.id),
          role: message.role,
          content: message.content
        })),
        { id: String(optimisticId), role: "user" as const, content }
      ],
      initialState: { conversationId }
    });
    chatAgentRef.current = agent;
    activeStream.current = stream;

    let checking = false;
    foregroundSync.current = async () => {
      const canCheck = () => acceptsStreamEvents() && stoppedAgent.current !== agent;
      if (checking || !canCheck()) return;
      checking = true;
      try {
        await refreshChat(conversationId, canCheck, {
          runId: executionRunId, partial: optimisticAssistant, acknowledge: acknowledgeMessage,
          finish: () => {
            // 流可能挂起，只有原任务已到终态才关闭本地订阅。
            terminalReceived = true;
            flushPendingDeltas(true);
            activeStream.current = null;
            agent.abortRun();
            setChatBusy(false);
          }
        });
      } catch {
        if (canCheck()) setSendError("网络连接中断，正在等待原任务响应。");
      } finally {
        checking = false;
      }
    };

    const subscriber: AgentSubscriber = {
      onCustomEvent: ({ event }) => {
        if (!acceptsStreamEvents()) return;
        if (event.name === "tuantuan.first_token_timing") {
          timing.serverTiming(event.value);
          return;
        }
        if (event.name === "tuantuan.progress") {
          const progress = event.value as RunProgress;
          if (progress?.version !== 1 || progress.run_id !== executionRunId) return;
          const agent = stream.agent.get();
          if ((agent.progress?.revision ?? 0) < progress.revision) stream.agent.publish({ ...agent, progress });
          return;
        }
        if (event.name === "tuantuan.cancelled") stoppedAgent.current = agent;
        if (event.name === "tuantuan.user_message") {
          const userMessage = event.value as ChatMessage;
          acknowledgeMessage();
          if (userMessage.payload?.web_search_options) {
            const resolved = webSearchOptionsFromMessage(userMessage);
            searchOptions = resolved;
            webSearch = resolved.enabled;
            webSearchTopic = resolved.topic;
            webSearchSourcePreference = resolved.source_preference;
          }
          if (userMessage.payload?.web_search_options?.provider) boundSearchProvider = userMessage.payload.web_search_options.provider;
          if (currentConversationIdRef.current === conversationId) {
            setChatMessages((current) => {
              let replaced = false;
              const messages = current.flatMap((message) => {
                if (![optimisticId, userMessage.id].includes(message.id)) return [message];
                if (replaced) return [];
                replaced = true;
                return [userMessage];
              });
              if (!replaced) {
                const assistantIndex = messages.findIndex((message) => message.id === optimisticAssistantId);
                messages.splice(assistantIndex < 0 ? messages.length : assistantIndex, 0, userMessage);
              }
              return messages;
            });
          }
        }
        if (event.name === "tuantuan.agent_event" && event.value && typeof event.value === "object") {
          updateAgentEvent(event.value as AgentRunResult["events"][number]);
        }
        if (event.name === "tuantuan.run_timing" && event.value && typeof event.value === "object") {
          const timing = event.value as { run_id?: string; started_at?: string };
          if (timing.run_id !== executionRunId || typeof timing.started_at !== "string"
            || !Number.isFinite(Date.parse(timing.started_at))) return;
          stream.agent.publish({ ...stream.agent.get(), started_at: timing.started_at });
        }
      },
      onTextMessageStartEvent: () => {
        if (!acceptsStreamEvents()) return;
        pendingTextDeltaRef.current = "";
        if (!document.hidden) flushPendingDeltas(true);
        stream.text.publish("");
      },
      onTextMessageContentEvent: ({ event }) => {
        if (!acceptsStreamEvents()) return;
        timing.receive(event.delta);
        pendingTextDeltaRef.current += event.delta;
        scheduleDeltaFlush();
      },
      onReasoningMessageStartEvent: ({ event }) => {
        updateAgentEvent({
          round: 0,
          tool_call_id: event.messageId.replace(/^reasoning:/, ""),
          tool_name: "agent_thinking",
          status: "running",
          message: ""
        });
      },
      onReasoningMessageContentEvent: ({ event, reasoningMessageBuffer }) => {
        if (!acceptsStreamEvents()) return;
        pendingReasoningRef.current.set(event.messageId.replace(/^reasoning:/, ""), {
          round: 0,
          message: reasoningMessageBuffer + event.delta
        });
        scheduleDeltaFlush();
      },
      onReasoningMessageEndEvent: ({ event, reasoningMessageBuffer }) => {
        const toolCallId = event.messageId.replace(/^reasoning:/, "");
        updateAgentEvent({
          round: 0,
          tool_call_id: toolCallId,
          tool_name: "agent_thinking",
          status: "done",
          message: reasoningMessageBuffer
        });
      },
      onToolCallStartEvent: ({ event }) => {
        updateAgentEvent({
          round: 0,
          tool_call_id: event.toolCallId,
          tool_name: event.toolCallName,
          status: "running",
          message: `正在执行 ${event.toolCallName}`
        });
      },
      onToolCallResultEvent: ({ event }) => {
        try {
          updateAgentEvent(JSON.parse(event.content) as AgentRunResult["events"][number]);
        } catch {
          updateAgentEvent({
            round: 0,
            tool_call_id: event.toolCallId,
            tool_name: "agent_tool",
            status: "done",
            message: event.content
          });
        }
      },
      onStateSnapshotEvent: ({ event }) => {
        handleTerminal(event.snapshot as Parameters<typeof handleTerminal>[0]);
      },
      onRunErrorEvent: ({ event }) => {
        if (acceptsStreamEvents()) {
          flushPendingDeltas(true);
          streamError = event.message || "流式执行失败";
        }
      }
    };

    try {
      await agent.runAgent(
        {
          runId: executionRunId,
          tools: [],
          context: [],
          forwardedProps: { conversationId, modelProfileId: selectedModelProfileId, client: "tuantuan-web", attachmentIds, visionAttachmentIds,
            ...(requestContext ? { contextOptions: requestContext } : {}),
            ...(attachmentRetry ? { retryAssistantMessageId: attachmentRetry.assistantId, skillId: attachmentRetry.skillId }
              : selectedSkillId === undefined ? {} : { skillId: selectedSkillId }),
            webSearch,
            ...(webSearchTopic === undefined ? {} : { webSearchTopic }),
            ...(webSearchSourcePreference === undefined ? {} : { webSearchSourcePreference }),
            ...(searchOptions?.strategy === undefined ? {} : { webSearchStrategy: searchOptions.strategy }),
            ...(searchOptions?.time_range === undefined ? {} : { webSearchTimeRange: searchOptions.time_range }),
            ...(searchOptions?.include_domains === undefined ? {} : { webSearchIncludeDomains: searchOptions.include_domains }),
            ...(expectedWebSearchProvider ? { webSearchProvider: expectedWebSearchProvider } : {}) }
        },
        subscriber
      );
      if (!terminalReceived) throw new Error(streamError || "AG-UI 消息流意外中断，请重试");

      void Promise.all([refreshConversations()]).catch((error: unknown) => {
        setErrorMessage(error instanceof Error ? error.message : "后台数据刷新失败");
      });
    } catch (error) {
      if (!isCurrentRun() || terminalReceived) return;
      flushPendingDeltas(true);
      activeStream.current = null;
      const partial = stream.text.get().trim() ? optimisticAssistant : undefined;
      if (!partial) setChatMessages(current => current.filter(message => ![optimisticId, optimisticAssistantId].includes(message.id)));
      if (stoppedAgent.current === agent) {
        setSendError("已停止生成。");
        return;
      }
      if (error instanceof DOMException && error.name === "AbortError" && !runAcknowledged && !partial) return;
      const draft: ChatRetryDraft = {
        content,
        modelProfileId: selectedModelProfileId,
        attachmentRetry,
        attachmentIds,
        visionAttachmentIds,
        webSearch,
        webSearchTopic,
        webSearchSourcePreference,
        webSearchOptions: searchOptions,
        ...(boundSearchProvider ? { webSearchProvider: boundSearchProvider } : {}),
        runId: executionRunId,
        ...(runAcknowledged || retryChatDraft?.runId === executionRunId && retryChatDraft.reason === "interrupted" ? { runAcknowledged: true } : {}),
        reason: "send_failed"
      };
      const networkFailure = !streamError && (error instanceof TypeError || !navigator.onLine);
      if (runAcknowledged || partial || networkFailure || (runIdOverride && retryChatDraft?.reason === "interrupted")) {
        recovery.current = { runId: executionRunId, partial, draft, acknowledge: acknowledgeMessage };
        setTracking(executionRunId);
        setRetryChatDraft({ ...draft, syncOnly: true });
        setSendError("网络连接中断，正在同步原任务。");
        await syncRun();
        return;
      }
      setSendError(streamError || (error instanceof Error ? error.message : "消息发送失败"));
      setRetryChatDraft(draft);
    } finally {
      if (chatAgentRef.current === agent) {
        flushPendingDeltas(false);
        activeStream.current = null;
        foregroundSync.current = null;
        chatAgentRef.current = null;
        setChatBusy(false);
      }
    }
  }

  async function retryAttachment(question: ChatMessage, assistantId: number, compact = false) {
    const attachments = question.payload?.attachments ?? [];
    const search = webSearchOptionsFromMessage(question);
    if (search.enabled && !webSearchEnabled) {
      setSendError("原问题使用了联网搜索，请先开启联网搜索再重试。");
      return;
    }
    const skill = question.payload?.skill_binding;
    await sendChatMessage(question.content, attachments.map(item => item.id),
      attachments.filter(item => item.kind === "image" && item.vision_status === "consented").map(item => item.id),
      search.enabled, search.topic, search.source_preference, undefined, undefined, undefined, undefined,
      search.provider, undefined, search, { assistantId, skillId: skill?.auto_selected ? null : skill?.id ?? null, compact });
  }

  async function retryChatMessage(draft: ChatRetryDraft) {
    if (draft.syncOnly) return syncRun();
    if (draft.reason === "interrupted" && draft.partialContent) {
      // 续写是用户明确发起的新轮次，不重放原问题或重新提交原附件。
      return sendChatMessage(`请从以下回答的断点继续写，只补充后续内容，不重复已有文字或已完成的操作。\n\n${draft.partialContent.slice(-2000)}`,
        [], [], webSearchEnabled);
    }
    const reconnecting = Boolean(draft.runId && (draft.runAcknowledged || draft.reason === "interrupted"));
    // Before an acknowledgement the server may still need to create the run.
    // In that case only the current session setting can authorize search.
    const searchEnabled = reconnecting ? draft.webSearch === true : webSearchEnabled && (!draft.attachmentRetry || draft.webSearch === true);
    const preserveSearchOptions = reconnecting || (searchEnabled && draft.webSearch === true);
    return sendChatMessage(
      draft.content, draft.attachmentIds, draft.visionAttachmentIds, searchEnabled,
      preserveSearchOptions ? draft.webSearchTopic : undefined,
      preserveSearchOptions ? draft.webSearchSourcePreference : undefined,
      undefined, draft.runId, draft.rewindMessageId, draft.modelProfileId,
      preserveSearchOptions ? draft.webSearchProvider : undefined,
      undefined, preserveSearchOptions ? draft.webSearchOptions : webSearchOptions, draft.attachmentRetry,
    );
  }

  async function stopChatGeneration() {
    if (!currentConversationId || !chatBusy || taskCancelBusy) return;
    const stopping = chatAgentRef.current;
    stoppedAgent.current = stopping;
    setTaskCancelBusy(true);
    setErrorMessage("");
    try {
      const result = await fetchJson<{ cancelled: boolean }>(
        `/agent/tasks/current/cancel?conversation_id=${currentConversationId}`,
        { method: "POST" }
      );
      if (!result.cancelled) {
        if (stoppedAgent.current === stopping) stoppedAgent.current = null;
        setNoticeMessage("没有可停止的任务");
      }
    } catch (error) {
      if (stoppedAgent.current === stopping) stoppedAgent.current = null;
      setErrorMessage(error instanceof Error ? error.message : "停止生成失败");
    } finally {
      setTaskCancelBusy(false);
    }
  }

  async function rewindChatToUserMessage(userMessageId: number) {
    if (!currentConversationId) throw new Error("请先选择一个对话");
    await fetchJson(
      `/chat/messages/${userMessageId}/tail?conversation_id=${currentConversationId}`,
      { method: "DELETE" }
    );
    await Promise.all([
      refreshChat(currentConversationId),
      refreshConversations(),
    ]);
  }

  const deleteChatTurn = useCallback(async (userMessageId: number) => {
    if (!currentConversationId) throw new Error("请先选择一个对话");
    setErrorMessageRef.current("");
    try {
      await fetchJson(`/chat/messages/${userMessageId}/turn?conversation_id=${currentConversationId}`, { method: "DELETE" });
      await Promise.all([refreshChat(currentConversationId), refreshConversationsRef.current()]);
      setNoticeMessageRef.current("已删除这轮问答");
    } catch (error) {
      setErrorMessageRef.current(error instanceof Error ? error.message : "删除这轮问答失败");
    }
  }, [currentConversationId, fetchJson, refreshChat]);

  async function replaceChatMessage(userMessageId: number, content?: string) {
    const sourceMessage = chatMessages.find((message) => message.id === userMessageId && message.role === "user");
    if (!sourceMessage) throw new Error(content === undefined ? "找不到要重新生成的用户消息" : "找不到要编辑的用户消息");
    const historicalSearch = webSearchOptionsFromMessage(sourceMessage);
    const search = webSearchEnabled && historicalSearch.enabled ? historicalSearch : undefined;
    await sendChatMessage(content ?? sourceMessage.content, [], [], webSearchEnabled,
      search?.topic, search?.source_preference, undefined, undefined, userMessageId, undefined, search?.provider, undefined, search);
  }

  function editChatMessage(userMessageId: number, content: string) {
    return replaceChatMessage(userMessageId, content);
  }

  function regenerateChatMessage(userMessageId: number) {
    return replaceChatMessage(userMessageId);
  }

  async function cancelCurrentTask() {
    setTaskCancelBusy(true);
    setErrorMessage("");
    try {
      await fetchJson(`/agent/tasks/current/cancel?conversation_id=${currentConversationId}`, { method: "POST" });
      await Promise.all([refreshChat(), refreshConversations()]);
      setNoticeMessage("任务已结束");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "结束当前任务失败");
    } finally {
      setTaskCancelBusy(false);
    }
  }
  useEffect(() => () => {
    chatAgentRef.current?.abortRun();
  }, []);
  const retryCompact = (question: ChatMessage, assistantId: number) => retryAttachment(question, assistantId, true);
  return { contextPreferences, contextOptions, onContextChange, retryCompact, chatMessages, setChatMessages, chatBusy, setChatBusy, modelUnavailable, setModelUnavailable, sendError, setSendError, retryChatDraft, setRetryChatDraft, chatAgentRef, taskCancelBusy, setTaskCancelBusy, chatAttachmentBusy, setChatAttachmentBusy, refreshChat, uploadChatAttachment, loadChatAttachment, removeChatAttachment, sendChatMessage, retryChatMessage, retryAttachment, stopChatGeneration, rewindChatToUserMessage, editChatMessage, regenerateChatMessage, deleteChatTurn, cancelCurrentTask };
}
