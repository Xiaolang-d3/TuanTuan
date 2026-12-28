import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AgentSubscriber, HttpAgent as HttpAgentType } from "@ag-ui/client";
import { createApiClient, fetchWithTimeout } from "../../api/client";
import { sessionHeaders } from "../../api/sessionHeaders";
import { createClientId } from "../../api/clientId";
import { continuationPrefix, interruptedRunRetryDraft, type DurableAgentRunSummary } from "../../durable-agent-run";
import { useContextPreferences } from "./useContextPreferences";
import type { AgentRunResult, ChatAttachment, ChatMessage, ChatRetryDraft, RunProgress, WebSearchOptions, WebSearchSourcePreference, WebSearchTopic } from "../../features/chat/types";
import { webSearchOptionsFromMessage, webSearchConfigurationIssue } from "./webSearchOptions";
import { chatAttachmentKind } from "./attachment-formats";
import { startFirstTextTiming } from "./first-text-timing";
import type { AgentCapabilities } from "../../types";
import type { RefObject } from "react";
import { createAssistantStream } from "./assistantStream";
import { createChatRunStore, createConversationRunEntry } from "./chatRunStore";
import { createConversationMessageCache, type ChatMessagesPage } from "./conversationMessageCache";
import { streamRunEvents, trackSseResponseSeq } from "./runEventsStream";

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


const CHAT_HISTORY_PAGE_SIZE = 40;

function normalizeMessagesPage(response: ChatMessage[] | ChatMessagesPage): ChatMessagesPage {
  return Array.isArray(response)
    ? { messages: response, has_more: false, next_before_id: null, remaining_count: 0 }
    : response;
}

function mergeLiveEntryMessages(
  messages: ChatMessage[],
  entry: ReturnType<typeof createConversationRunEntry>,
): ChatMessage[] {
  if (entry.attachmentRetry) {
    return [...messages.filter((item) => item.id !== entry.optimisticAssistantId), entry.stream.message];
  }
  return [
    ...messages.filter((item) => ![entry.optimisticId, entry.optimisticAssistantId].includes(item.id)),
    ...(entry.userMessage && messages.some((item) => item.id === entry.userMessage!.id)
      ? []
      : [entry.userMessage ?? entry.optimisticMessage]),
    entry.stream.message,
  ];
}

type Options = { contextScope?: string; apiBase: string; accessToken: string; fetchJson: ReturnType<typeof createApiClient>; currentConversationId: number | null; currentConversationIdRef: RefObject<number | null>; modelProfileId?: string | null; preserveSendErrorOnConversationChange?: boolean; setErrorMessage: (message: string) => void; setNoticeMessage: (message: string) => void; refreshConversations: () => Promise<unknown>; onLibraryChanged: () => Promise<void> };

/** 管理当前会话的历史记录、流式发送、重试及取消操作。 */
export function useChatRun({ contextScope, apiBase, accessToken, fetchJson, currentConversationId, currentConversationIdRef, modelProfileId, selectedSkillId, webSearchEnabled = false, webSearchOptions, preserveSendErrorOnConversationChange = false, setErrorMessage, setNoticeMessage, refreshConversations, onLibraryChanged }: Options & { selectedSkillId?: string | null; webSearchEnabled?: boolean; webSearchOptions?: WebSearchOptions }) {
  const contextPreferences = useContextPreferences(contextScope, currentConversationId);
  const { contextOptions, onContextChange } = contextPreferences;
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [historyCursor, setHistoryCursor] = useState<{ beforeId: number | null; remainingCount: number }>({ beforeId: null, remainingCount: 0 });
  const loadingOlderRef = useRef(false);

  const store = useRef(createChatRunStore()).current;
  const messageCache = useRef(createConversationMessageCache(10)).current;
  useEffect(() => {
    messageCache.clear();
  }, [apiBase, accessToken, contextScope, messageCache]);
  const conversationRunStatuses = useSyncExternalStore(store.subscribe, store.getStatuses, store.getStatuses);
  const [manualBusy, setManualBusy] = useState(false);
  const chatBusy = manualBusy || (currentConversationId !== null && conversationRunStatuses[currentConversationId] === "running");

  const [modelUnavailable, setModelUnavailable] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);

  const [retryChatDraft, setRetryChatDraft] = useState<ChatRetryDraft | null>(null);

  const chatAgentRef = useRef<HttpAgentType | null>(null);
  const currentRun = store.getRun(currentConversationId);
  chatAgentRef.current = currentRun?.status === "running" ? currentRun.agent : null;

  const [taskCancelBusy, setTaskCancelBusy] = useState(false);

  const [chatAttachmentBusy, setChatAttachmentBusy] = useState(false);
  const [tracking, setTracking] = useState<string>();
  const recovery = useRef<{ runId: string; partial?: ChatMessage; draft?: ChatRetryDraft; syncing?: boolean; acknowledge?: () => void } | null>(null);
  const refreshRevision = useRef(0);
  const foregroundSync = useRef<(() => void) | null>(null);
  const attachingRef = useRef(new Set<number>());
  const runSeqsRef = useRef(new Map<string, number>());
  function recordRunSeq(runId: string, seq: number) {
    const prev = runSeqsRef.current.get(runId) ?? 0;
    if (seq <= prev) return;
    runSeqsRef.current.delete(runId);
    runSeqsRef.current.set(runId, seq);
    if (runSeqsRef.current.size > 32) {
      const oldest = runSeqsRef.current.keys().next().value;
      if (oldest !== undefined) runSeqsRef.current.delete(oldest);
    }
  }
  const setErrorMessageRef = useRef(setErrorMessage);
  setErrorMessageRef.current = setErrorMessage;
  const setNoticeMessageRef = useRef(setNoticeMessage);
  setNoticeMessageRef.current = setNoticeMessage;
  const refreshConversationsRef = useRef(refreshConversations);
  refreshConversationsRef.current = refreshConversations;


  useEffect(() => {
    store.markRead(currentConversationId);
    setTracking(undefined);
    setHistoryCursor({ beforeId: null, remainingCount: 0 });
    loadingOlderRef.current = false;
    const onVisibilityChange = () => {
      const entry = store.getRun(currentConversationIdRef.current);
      if (!entry || entry.status !== "running") return;
      if (!document.hidden) return entry.flushPendingDeltas(true);
      entry.cancelRaf();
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
    };
  }, [currentConversationId, currentConversationIdRef, store]);

  useEffect(() => {
    if (!preserveSendErrorOnConversationChange) setSendError(null);
  }, [currentConversationId, preserveSendErrorOnConversationChange]);

  const attachLiveRunEvents = useCallback(async (
    conversationId: number,
    run: DurableAgentRunSummary,
    messages: ChatMessage[],
    partial?: ChatMessage,
  ) => {
    if (store.getRun(conversationId)?.status === "running" || attachingRef.current.has(conversationId) || typeof globalThis.fetch !== "function") return;
    attachingRef.current.add(conversationId);
    const seededPartial = Boolean(partial?.content);
    const afterSeq = seededPartial ? (runSeqsRef.current.get(run.run_id) ?? 0) : 0;
    const controller = new AbortController();
    const optimisticId = -(run.user_message_id ?? Date.now());
    const optimisticAssistantId = -Math.abs(run.user_message_id ?? Date.now()) - 1;
    const stream = createAssistantStream(optimisticAssistantId, partial?.created_at ?? messages.at(-1)?.created_at ?? new Date().toISOString());
    if (afterSeq > 0 && partial?.content) stream.text.publish(partial.content);
    let preserveSeededText = afterSeq > 0 && seededPartial;
    const entry = createConversationRunEntry({
      conversationId,
      runId: run.run_id,
      optimisticId,
      optimisticAssistantId,
      optimisticMessage: messages.at(-1) ?? { id: optimisticId, role: "user", content: "", created_at: stream.message.created_at },
      stream,
    }, mergeAgentEvent);
    entry.userMessage = messages.find(item => item.id === run.user_message_id);
    entry.lastSeq = afterSeq;
    entry.abort = () => controller.abort();
    const isViewing = () => currentConversationIdRef.current === conversationId;
    const isCurrentRun = () => store.getRun(conversationId) === entry;
    const acceptsStreamEvents = () => !entry.terminalReceived && isCurrentRun();
    const reasoningBuffers = new Map<string, string>();
    let opened = false;

    const updateAgentEvent = (agentEvent: AgentRunResult["events"][number]) => {
      if (!acceptsStreamEvents()) return;
      entry.pendingReasoning.delete(agentEvent.tool_call_id);
      if (!entry.pendingText && entry.pendingReasoning.size === 0) entry.cancelRaf();
      const next = mergeAgentEvent(stream.agent.get(), agentEvent);
      stream.agent.publish(next);
      if (agentEvent.tool_name !== "agent_thinking") stream.activity.publish(next);
    };

    try {
      const outcome = await streamRunEvents({
        apiBase,
        accessToken,
        runId: run.run_id,
        afterSeq,
        signal: controller.signal,
        onOpen: () => {
          opened = true;
          store.setRun(conversationId, entry);
          if (isViewing()) {
            recovery.current = null;
            setTracking(undefined);
            setSendError(null);
            setRetryChatDraft(null);
            setChatMessages((current) => [...current.filter((item) => item.id >= 0), entry.stream.message]);
          }
        },
        onSeq: (seq) => {
          entry.lastSeq = seq;
          recordRunSeq(run.run_id, seq);
        },
        onEvent: (event) => {
          if (!acceptsStreamEvents()) return;
          const type = event.type;
          if (type === "TEXT_MESSAGE_END") {
            preserveSeededText = false;
            return;
          }
          if (type === "TEXT_MESSAGE_START") {
            if (preserveSeededText) {
              preserveSeededText = false;
              return;
            }
            entry.pendingText = "";
            if (!document.hidden) entry.flushPendingDeltas(true);
            stream.text.publish("");
            return;
          }
          if (type === "TEXT_MESSAGE_CONTENT" && typeof event.delta === "string") {
            preserveSeededText = false;
            entry.pendingText += event.delta;
            entry.scheduleDeltaFlush(acceptsStreamEvents);
            return;
          }
          if (type === "REASONING_MESSAGE_START" && typeof event.messageId === "string") {
            const toolCallId = event.messageId.replace(/^reasoning:/, "");
            reasoningBuffers.set(toolCallId, "");
            updateAgentEvent({ round: 0, tool_call_id: toolCallId, tool_name: "agent_thinking", status: "running", message: "" });
            return;
          }
          if (type === "REASONING_MESSAGE_CONTENT" && typeof event.messageId === "string" && typeof event.delta === "string") {
            const toolCallId = event.messageId.replace(/^reasoning:/, "");
            const nextText = (reasoningBuffers.get(toolCallId) ?? "") + event.delta;
            reasoningBuffers.set(toolCallId, nextText);
            entry.pendingReasoning.set(toolCallId, { round: 0, message: nextText });
            entry.scheduleDeltaFlush(acceptsStreamEvents);
            return;
          }
          if (type === "REASONING_MESSAGE_END" && typeof event.messageId === "string") {
            const toolCallId = event.messageId.replace(/^reasoning:/, "");
            updateAgentEvent({
              round: 0,
              tool_call_id: toolCallId,
              tool_name: "agent_thinking",
              status: "done",
              message: reasoningBuffers.get(toolCallId) ?? "",
            });
            return;
          }
          if (type === "TOOL_CALL_START" && typeof event.toolCallId === "string" && typeof event.toolCallName === "string") {
            updateAgentEvent({
              round: 0,
              tool_call_id: event.toolCallId,
              tool_name: event.toolCallName,
              status: "running",
              message: `正在执行 ${event.toolCallName}`,
            });
            return;
          }
          if (type === "TOOL_CALL_RESULT" && typeof event.toolCallId === "string" && typeof event.content === "string") {
            try {
              updateAgentEvent(JSON.parse(event.content) as AgentRunResult["events"][number]);
            } catch {
              updateAgentEvent({
                round: 0,
                tool_call_id: event.toolCallId,
                tool_name: "agent_tool",
                status: "done",
                message: event.content,
              });
            }
            return;
          }
          if (type === "CUSTOM" && typeof event.name === "string") {
            if (event.name === "tuantuan.cancelled") {
              entry.stoppedByUser = true;
              return;
            }
            if (event.name === "tuantuan.progress" && event.value && typeof event.value === "object") {
              const progress = event.value as RunProgress;
              if (progress.version !== 1 || progress.run_id !== run.run_id) return;
              const agentState = stream.agent.get();
              if ((agentState.progress?.revision ?? 0) < progress.revision) {
                stream.agent.publish({ ...agentState, progress });
              }
              return;
            }
            if (event.name === "tuantuan.agent_event" && event.value && typeof event.value === "object") {
              updateAgentEvent(event.value as AgentRunResult["events"][number]);
              return;
            }
            if (event.name === "tuantuan.run_timing" && event.value && typeof event.value === "object") {
              const runTiming = event.value as { run_id?: string; started_at?: string };
              if (runTiming.run_id === run.run_id && typeof runTiming.started_at === "string"
                && Number.isFinite(Date.parse(runTiming.started_at))) {
                stream.agent.publish({ ...stream.agent.get(), started_at: runTiming.started_at });
              }
              return;
            }
            if (event.name === "tuantuan.user_message" && event.value && typeof event.value === "object") {
              const userMsg = event.value as ChatMessage;
              entry.userMessage = userMsg;
              if (isViewing()) {
                setChatMessages((current) => current.some((item) => item.id === userMsg.id)
                  ? current.map((item) => (item.id === userMsg.id ? userMsg : item))
                  : [...current.filter((item) => item.id !== optimisticAssistantId), userMsg, entry.stream.message]);
              }
            }
            return;
          }
          if (type === "STATE_SNAPSHOT" && event.snapshot && typeof event.snapshot === "object") {
            const snapshot = event.snapshot as {
              tuantuan?: { status?: string; userMessage?: ChatMessage; assistantMessage?: ChatMessage };
            };
            const tuantuan = snapshot.tuantuan;
            if (!tuantuan?.userMessage || !tuantuan?.assistantMessage) return;
            entry.terminalReceived = true;
            entry.flushPendingDeltas(false);
            if (isViewing()) {
              setChatMessages((current) => [
                ...current.filter((item) => ![optimisticId, optimisticAssistantId, tuantuan.userMessage!.id, tuantuan.assistantMessage!.id].includes(item.id)),
                tuantuan.userMessage!,
                tuantuan.assistantMessage!,
              ]);
              setModelUnavailable(null);
              setSendError(null);
              setRetryChatDraft(null);
            }
            store.finishRun(conversationId, entry, !isViewing());
            messageCache.invalidate(conversationId);
            void Promise.all([refreshConversationsRef.current()]).catch(() => undefined);
            return;
          }
          if (type === "RUN_ERROR" && typeof event.message === "string" && isViewing()) {
            entry.flushPendingDeltas(true);
            setSendError(event.message || "流式执行失败");
          }
        },
      });
      if (outcome === "unavailable" || !opened) return;
    } catch {
      if (!opened) return;
    } finally {
      attachingRef.current.delete(conversationId);
      if (opened && store.getRun(conversationId) === entry && !entry.terminalReceived && entry.status === "running") {
        entry.flushPendingDeltas(true);
        store.removeRun(conversationId, entry);
        if (isViewing() && !entry.stoppedByUser) {
          const resumedPartial = stream.text.get().trim() ? stream.message : partial;
          recovery.current = { runId: run.run_id, partial: resumedPartial };
          setTracking(run.run_id);
          setSendError("原任务仍在运行，正在同步状态。");
        } else if (!isViewing()) {
          messageCache.invalidate(conversationId);
        }
      }
    }
  }, [accessToken, apiBase, currentConversationIdRef, messageCache, store]);

  const refreshChat = useCallback(async (conversationId = currentConversationId, shouldApply?: () => boolean,
    live?: { runId: string; partial: ChatMessage; acknowledge: () => void; finish: () => void }) => {
    if (!conversationId) return;
    const revision = ++refreshRevision.current;
    const pending = live ?? recovery.current;
    const initialLive = !live ? store.getRun(conversationId) : undefined;
    const current = () => revision === refreshRevision.current && conversationId === currentConversationIdRef.current
      && (!shouldApply || shouldApply());
    const cached = !live && !recovery.current ? messageCache.get(conversationId) : null;
    if (cached) {
      setHistoryCursor({ beforeId: cached.has_more ? cached.next_before_id : null, remainingCount: cached.remaining_count });
      setChatMessages(
        initialLive?.status === "running"
          ? mergeLiveEntryMessages(cached.messages, initialLive)
          : cached.messages
      );
    }
    const readRun = () => fetchJson<{ run: DurableAgentRunSummary | null }>(`/agent/runs/current?conversation_id=${conversationId}`);
    const readMessages = async () => {
      const cacheVersion = messageCache.version(conversationId);
      const page = normalizeMessagesPage(
        await fetchJson<ChatMessage[] | ChatMessagesPage>(
          `/chat/messages?conversation_id=${conversationId}&paged=1&limit=${CHAT_HISTORY_PAGE_SIZE}`
        )
      );
      messageCache.set(conversationId, page, cacheVersion);
      return page;
    };
    // 断流后先核对原任务。运行期间只读状态，避免反复下载整段历史。
    const [response, history] = await Promise.all([readRun(), pending ? undefined : readMessages()]);
    if (!current()) return history?.messages;
    const activeEntry = !live ? store.getRun(conversationId) : undefined;
    if (activeEntry?.status === "running") {
      const page = history ?? await readMessages();
      if (!current()) return page.messages;
      const messages = page.messages;
      activeEntry.flushPendingDeltas(true);
      setChatMessages(mergeLiveEntryMessages(messages, activeEntry));
      setHistoryCursor({ beforeId: page.has_more ? page.next_before_id : null, remainingCount: page.remaining_count });
      recovery.current = null;
      setTracking(undefined);
      return messages;
    }
    if (initialLive?.terminalReceived) return history?.messages;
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
    if (pending && running && run) {
      if (!live) {
        setTracking(pending.runId);
        setSendError("原任务仍在运行，正在同步状态。");
        void attachLiveRunEvents(conversationId, run, [], pending.partial);
      }
      return;
    }
    const page = history ?? await readMessages();
    if (!current()) return page.messages;
    const messages = page.messages;
    const user = messages.at(-1);
    if (live && run?.status === "completed" && user?.role !== "assistant") return;
    live?.finish();
    setHistoryCursor({ beforeId: page.has_more ? page.next_before_id : null, remainingCount: page.remaining_count });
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
      void attachLiveRunEvents(conversationId, run, messages, partial);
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
  }, [attachLiveRunEvents, currentConversationId, currentConversationIdRef, fetchJson, messageCache]);

  const prefetchConversation = useCallback((conversationId: number) => {
    if (!conversationId || conversationId === currentConversationIdRef.current || store.getRun(conversationId)?.status === "running") return;
    void messageCache.prefetch(conversationId, async () => normalizeMessagesPage(
      await fetchJson<ChatMessage[] | ChatMessagesPage>(
        `/chat/messages?conversation_id=${conversationId}&paged=1&limit=${CHAT_HISTORY_PAGE_SIZE}`
      )
    ));
  }, [currentConversationIdRef, fetchJson, messageCache, store]);

  const loadMessagesAround = useCallback(async (conversationId: number, messageId: number, shouldApply?: () => boolean) => {
    if (!conversationId) return [];
    const revision = ++refreshRevision.current;
    const isCurrent = () => revision === refreshRevision.current && conversationId === currentConversationIdRef.current
      && (!shouldApply || shouldApply());
    const [runRes, page] = await Promise.all([
      fetchJson<{ run: DurableAgentRunSummary | null }>(`/agent/runs/current?conversation_id=${conversationId}`),
      fetchJson<ChatMessage[] | ChatMessagesPage>(
        `/chat/messages?conversation_id=${conversationId}&paged=1&limit=${CHAT_HISTORY_PAGE_SIZE}&around_id=${messageId}`
      ).then(normalizeMessagesPage),
    ]);
    if (!isCurrent()) return page.messages;
    setHistoryCursor({ beforeId: page.has_more ? page.next_before_id : null, remainingCount: page.remaining_count });
    const activeEntry = store.getRun(conversationId);
    if (activeEntry?.status === "running") {
      activeEntry.flushPendingDeltas(true);
      setChatMessages(mergeLiveEntryMessages(page.messages, activeEntry));
      return page.messages;
    }
    setChatMessages(page.messages);
    const run = runRes.run;
    if (run && run.status !== "cancelled" && !run.cancel_requested && (run.status === "running" || run.status === "queued")) {
      recovery.current = { runId: run.run_id };
      setTracking(run.run_id);
      setSendError("原任务仍在运行，正在同步状态。");
      void attachLiveRunEvents(conversationId, run, page.messages);
    }
    return page.messages;
  }, [attachLiveRunEvents, currentConversationIdRef, fetchJson, store]);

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

  const loadOlderMessages = useCallback(async () => {
    const conversationId = currentConversationIdRef.current;
    const beforeId = historyCursor.beforeId;
    if (!conversationId || beforeId === null || loadingOlderRef.current) return 0;
    loadingOlderRef.current = true;
    const revision = refreshRevision.current;
    try {
      const page = normalizeMessagesPage(await fetchJson<ChatMessage[] | ChatMessagesPage>(
        `/chat/messages?conversation_id=${conversationId}&paged=1&limit=${CHAT_HISTORY_PAGE_SIZE}&before_id=${beforeId}`
      ));
      if (revision !== refreshRevision.current || conversationId !== currentConversationIdRef.current) return 0;
      setHistoryCursor({ beforeId: page.has_more ? page.next_before_id : null, remainingCount: page.remaining_count });
      if (page.messages.length) {
        setChatMessages((current) => {
          const existingIds = new Set(current.map((item) => item.id));
          const older = page.messages.filter((item) => !existingIds.has(item.id));
          return older.length ? [...older, ...current] : current;
        });
      }
      return page.messages.length;
    } finally {
      loadingOlderRef.current = false;
    }
  }, [currentConversationIdRef, fetchJson, historyCursor.beforeId]);

  const loadAllOlderMessages = useCallback(async () => {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId || historyCursor.remainingCount === 0 || loadingOlderRef.current) return 0;
    loadingOlderRef.current = true;
    const revision = refreshRevision.current;
    try {
      const page = normalizeMessagesPage(await fetchJson<ChatMessage[] | ChatMessagesPage>(
        `/chat/messages?conversation_id=${conversationId}`
      ));
      if (revision !== refreshRevision.current || conversationId !== currentConversationIdRef.current) return 0;
      setHistoryCursor({ beforeId: null, remainingCount: 0 });
      const activeEntry = store.getRun(conversationId);
      if (activeEntry?.status === "running") {
        activeEntry.flushPendingDeltas(true);
        setChatMessages(mergeLiveEntryMessages(page.messages, activeEntry));
      } else {
        setChatMessages(page.messages);
      }
      return page.messages.length;
    } finally {
      loadingOlderRef.current = false;
    }
  }, [currentConversationIdRef, fetchJson, historyCursor.remainingCount, store]);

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
      uploadForm.append("auto_parse", "true");
      uploadForm.append("parse_mode", "fast");
      const attachment = await fetchJson<ChatAttachment>("/attachments", { method: "POST", body: uploadForm, signal });
      uploadedAttachmentId = attachment.id;
      signal?.throwIfAborted();
      let parsed = attachment;
      if (parsed.parse_status !== "parsed") {
        onParsing?.();
        const parseForm = new FormData();
        parseForm.append("mode", "fast");
        parsed = await fetchJson<ChatAttachment>(`/attachments/${attachment.id}/parse`, { method: "POST", body: parseForm, signal });
        signal?.throwIfAborted();
      }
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
    const targetConversationId = args[6] ?? currentConversationId;
    if (!targetConversationId || store.isRunning(targetConversationId)) return false;
    store.setStarting(targetConversationId, true);
    try { return await executeChatMessage(...args); }
    finally {
      store.setStarting(targetConversationId, false);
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
    if (!content || !targetConversationId || store.getRun(targetConversationId)?.status === "running") return;
    const isViewing = () => currentConversationIdRef.current === targetConversationId;
    // Consent is explicit on new turns. On a confirmed reconnect the caller
    // supplies the original run's consent and the server enforces its binding.
    let webSearch = webSearchOverride ?? webSearchEnabled;
    const settings = webSearchOptionsOverride ?? (runIdOverride ? undefined : webSearchOptions);
    let searchOptions = webSearch && settings?.enabled ? settings : undefined;
    let webSearchTopic = webSearchTopicOverride ?? searchOptions?.topic;
    let webSearchSourcePreference = webSearchSourcePreferenceOverride ?? searchOptions?.source_preference;
    if (isViewing()) {
      setModelUnavailable(null);
      setSendError(null);
    }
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
        if (isViewing()) {
          setSendError(error instanceof Error ? error.message : "无法核对原任务的搜索服务");
          setRetryChatDraft({ content, modelProfileId: selectedModelProfileId, attachmentIds, visionAttachmentIds, webSearch, webSearchTopic, webSearchSourcePreference,
            attachmentRetry, webSearchOptions: searchOptions, webSearchProvider: expectedWebSearchProvider, ...(runIdOverride ? { runId: runIdOverride } : {}), ...(rewindMessageId !== undefined ? { rewindMessageId } : {}), reason: "send_failed" });
        }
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
    const timing = startFirstTextTiming(submittedAt, executionRunId);
    // 检查点草稿已绑定会话末尾的原问题，重连时沿用它，避免确认前出现第二个气泡。
    const resumedQuestion = runIdOverride && retryChatDraft?.reason === "interrupted" && retryChatDraft.runId === runIdOverride
      ? chatMessages.at(-1) : undefined;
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
    const stream = createAssistantStream(optimisticAssistantId, optimisticMessage.created_at);
    const optimisticAssistant = stream.message;
    if (isViewing()) {
      refreshRevision.current++;
      recovery.current = null;
      setTracking(undefined);
      setRetryChatDraft(null);
      setErrorMessage("");
      setNoticeMessage("");
      setChatMessages(current => attachmentRetry || resumedQuestion ? [...current, optimisticAssistant] : [...(historyOverride ?? current), optimisticMessage, optimisticAssistant]);
    }
    timing.attach(optimisticAssistant);
    const entry = createConversationRunEntry({
      conversationId,
      runId: executionRunId,
      optimisticId,
      optimisticAssistantId,
      optimisticMessage,
      stream,
      attachmentRetry,
    }, mergeAgentEvent);
    entry.userMessage = resumedQuestion;
    let streamError: string | null = null;
    const isCurrentRun = () => store.getRun(conversationId) === entry;
    const acceptsStreamEvents = () => !entry.terminalReceived && isCurrentRun();

    const updateAgentEvent = (agentEvent: AgentRunResult["events"][number]) => {
      if (!acceptsStreamEvents()) return;
      // Clear any buffered reasoning delta for this tool_call_id so a pending rAF cannot overwrite a newer/terminal state.
      entry.pendingReasoning.delete(agentEvent.tool_call_id);
      if (!entry.pendingText && entry.pendingReasoning.size === 0) entry.cancelRaf();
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
      if (entry.terminalReceived || !isCurrentRun()) return;
      entry.terminalReceived = true;
      entry.flushPendingDeltas(false);
      acknowledgeMessage();
      const { userMessage, assistantMessage } = snapshot.tuantuan;
      if (snapshot.tuantuan.status === "done" || snapshot.tuantuan.status === "waiting_user") {
        timing.receive(assistantMessage.content);
        timing.attach(assistantMessage);
      }
      if (isViewing()) {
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
        // A persisted terminal answer owns its error and retry action. A failed
        // image/search operation does not mean the chat model is unavailable.
        setModelUnavailable(null);
        setSendError(null);
        setRetryChatDraft(null);
      }
      if (assistantMessage.payload?.agent?.events.some((event) =>
        event.tool_name === "propose_library_knowledge" && event.status === "done"
      )) {
        void onLibraryChanged().catch((error: unknown) => {
          setErrorMessage(error instanceof Error ? error.message : "资料库刷新失败");
        });
      }
      store.finishRun(conversationId, entry, !isViewing());
      messageCache.invalidate(conversationId);
      if (chatAgentRef.current === agent) chatAgentRef.current = null;
    };

    const agent = new HttpAgent({
      url: `${apiBase}/ag-ui`,
      fetch: async (url, requestInit) => {
        timing.sending();
        const response = await fetchWithTimeout(url, requestInit, 600_000);
        return trackSseResponseSeq(response, (seq) => {
          entry.lastSeq = seq;
          recordRunSeq(executionRunId, seq);
        });
      },
      headers: sessionHeaders(apiBase, accessToken),
      agentId: "tuantuan",
      threadId: String(conversationId),
      initialMessages: [
        // 服务端按 conversationId 从数据库组装历史，仅发送本轮用户消息以减少长对话请求体。
        { id: String(optimisticId), role: "user" as const, content }
      ],
      initialState: { conversationId }
    });
    entry.agent = agent;
    store.setRun(conversationId, entry);
    if (isViewing()) chatAgentRef.current = agent;

    let checking = false;
    const syncLiveRun = async () => {
      const canCheck = () => acceptsStreamEvents() && isViewing() && !entry.stoppedByUser;
      if (checking || !canCheck()) return;
      checking = true;
      try {
        await refreshChat(conversationId, canCheck, {
          runId: executionRunId, partial: optimisticAssistant, acknowledge: acknowledgeMessage,
          finish: () => {
            // 流可能挂起，只有原任务已到终态才关闭本地订阅。
            entry.terminalReceived = true;
            entry.flushPendingDeltas(true);
            store.removeRun(conversationId, entry);
            agent.abortRun();
            if (chatAgentRef.current === agent) chatAgentRef.current = null;
          }
        });
      } catch {
        if (canCheck()) setSendError("网络连接中断，正在等待原任务响应。");
      } finally {
        checking = false;
      }
    };
    if (isViewing()) foregroundSync.current = syncLiveRun;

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
        if (event.name === "tuantuan.cancelled") entry.stoppedByUser = true;
        if (event.name === "tuantuan.user_message") {
          const userMessage = event.value as ChatMessage;
          entry.userMessage = userMessage;
          acknowledgeMessage();
          if (userMessage.payload?.web_search_options) {
            const resolved = webSearchOptionsFromMessage(userMessage);
            searchOptions = resolved;
            webSearch = resolved.enabled;
            webSearchTopic = resolved.topic;
            webSearchSourcePreference = resolved.source_preference;
          }
          if (userMessage.payload?.web_search_options?.provider) boundSearchProvider = userMessage.payload.web_search_options.provider;
          if (isViewing()) {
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
        entry.pendingText = "";
        if (!document.hidden) entry.flushPendingDeltas(true);
        stream.text.publish("");
      },
      onTextMessageContentEvent: ({ event }) => {
        if (!acceptsStreamEvents()) return;
        timing.receive(event.delta);
        entry.pendingText += event.delta;
        entry.scheduleDeltaFlush(acceptsStreamEvents);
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
        entry.pendingReasoning.set(event.messageId.replace(/^reasoning:/, ""), {
          round: 0,
          message: reasoningMessageBuffer + event.delta
        });
        entry.scheduleDeltaFlush(acceptsStreamEvents);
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
          entry.flushPendingDeltas(true);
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
      if (!entry.terminalReceived) throw new Error(streamError || "AG-UI 消息流意外中断，请重试");

      void Promise.all([refreshConversations()]).catch((error: unknown) => {
        setErrorMessage(error instanceof Error ? error.message : "后台数据刷新失败");
      });
    } catch (error) {
      if (!isCurrentRun() || entry.terminalReceived) return;
      entry.flushPendingDeltas(true);
      store.removeRun(conversationId, entry);
      messageCache.invalidate(conversationId);
      if (!isViewing()) return;
      const partial = stream.text.get().trim() ? optimisticAssistant : undefined;
      if (!partial) setChatMessages(current => current.filter(message => ![optimisticId, optimisticAssistantId].includes(message.id)));
      if (entry.stoppedByUser) {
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
      if (store.getRun(conversationId) === entry && entry.status === "running") {
        entry.flushPendingDeltas(false);
        store.removeRun(conversationId, entry);
      }
      if (chatAgentRef.current === agent) {
        foregroundSync.current = null;
        chatAgentRef.current = null;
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
      return sendChatMessage(continuationPrefix + draft.partialContent.slice(-2000),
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
    const entry = store.getRun(currentConversationId);
    if (entry) entry.stoppedByUser = true;
    setTaskCancelBusy(true);
    setErrorMessage("");
    try {
      const result = await fetchJson<{ cancelled: boolean }>(
        `/agent/tasks/current/cancel?conversation_id=${currentConversationId}`,
        { method: "POST" }
      );
      if (!result.cancelled) {
        if (entry) entry.stoppedByUser = false;
        setNoticeMessage("没有可停止的任务");
      }
    } catch (error) {
      if (entry) entry.stoppedByUser = false;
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
    messageCache.invalidate(currentConversationId);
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
      messageCache.invalidate(currentConversationId);
      await Promise.all([refreshChat(currentConversationId), refreshConversationsRef.current()]);
      setNoticeMessageRef.current("已删除这轮问答");
    } catch (error) {
      setErrorMessageRef.current(error instanceof Error ? error.message : "删除这轮问答失败");
    }
  }, [currentConversationId, fetchJson, messageCache, refreshChat]);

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
      if (currentConversationId) messageCache.invalidate(currentConversationId);
      await Promise.all([refreshChat(), refreshConversations()]);
      setNoticeMessage("任务已结束");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "结束当前任务失败");
    } finally {
      setTaskCancelBusy(false);
    }
  }
  useEffect(() => () => {
    store.abortAll();
  }, [store]);
  const retryCompact = (question: ChatMessage, assistantId: number) => retryAttachment(question, assistantId, true);
  return { contextPreferences, contextOptions, onContextChange, retryCompact, chatMessages, setChatMessages, olderMessageCount: historyCursor.remainingCount, loadOlderMessages, loadAllOlderMessages, loadMessagesAround, prefetchConversation, invalidateMessageCache: messageCache.invalidate, chatBusy, setChatBusy: setManualBusy, conversationRunStatuses, modelUnavailable, setModelUnavailable, sendError, setSendError, retryChatDraft, setRetryChatDraft, chatAgentRef, taskCancelBusy, setTaskCancelBusy, chatAttachmentBusy, setChatAttachmentBusy, refreshChat, uploadChatAttachment, loadChatAttachment, removeChatAttachment, sendChatMessage, retryChatMessage, retryAttachment, stopChatGeneration, rewindChatToUserMessage, editChatMessage, regenerateChatMessage, deleteChatTurn, cancelCurrentTask };
}
