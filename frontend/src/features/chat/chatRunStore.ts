import type { HttpAgent as HttpAgentType } from "@ag-ui/client";
import { createAssistantStream } from "./assistantStream";
import type { AgentRunResult, ChatMessage, ChatRetryDraft } from "./types";

export type ConversationRunStatus = "running" | "unread";

export type ConversationRunEntry = {
  conversationId: number;
  runId: string;
  agent: HttpAgentType | null;
  lastSeq: number;
  abort?: () => void;
  stream: ReturnType<typeof createAssistantStream>;
  optimisticId: number;
  optimisticAssistantId: number;
  optimisticMessage: ChatMessage;
  userMessage?: ChatMessage;
  attachmentRetry?: ChatRetryDraft["attachmentRetry"];
  status: ConversationRunStatus;
  stoppedByUser: boolean;
  terminalReceived: boolean;
  pendingText: string;
  pendingReasoning: Map<string, { round: number; message: string }>;
  rafId: number | null;
  lastFrame: { time: number; backlog: boolean } | null;
  flushPendingDeltas: (apply?: boolean, frameTime?: number) => void;
  scheduleDeltaFlush: (acceptsStreamEvents: () => boolean) => void;
  cancelRaf: () => void;
};

type MergeAgentEventFn = (
  agent: AgentRunResult,
  event: AgentRunResult["events"][number],
) => AgentRunResult;

export function createConversationRunEntry(
  params: {
    conversationId: number;
    runId: string;
    optimisticId: number;
    optimisticAssistantId: number;
    optimisticMessage: ChatMessage;
    stream: ReturnType<typeof createAssistantStream>;
    attachmentRetry?: ChatRetryDraft["attachmentRetry"];
  },
  mergeAgentEvent: MergeAgentEventFn,
): ConversationRunEntry {
  const entry: ConversationRunEntry = {
    conversationId: params.conversationId,
    runId: params.runId,
    agent: null,
    lastSeq: 0,
    stream: params.stream,
    optimisticId: params.optimisticId,
    optimisticAssistantId: params.optimisticAssistantId,
    optimisticMessage: params.optimisticMessage,
    attachmentRetry: params.attachmentRetry,
    status: "running",
    stoppedByUser: false,
    terminalReceived: false,
    pendingText: "",
    pendingReasoning: new Map(),
    rafId: null,
    lastFrame: null,
    cancelRaf() {
      if (entry.rafId !== null) {
        window.cancelAnimationFrame(entry.rafId);
        entry.rafId = null;
      }
    },
    flushPendingDeltas(apply = false, frameTime?: number) {
      entry.cancelRaf();
      if (!apply) {
        entry.pendingText = "";
        entry.pendingReasoning.clear();
        entry.lastFrame = null;
        return;
      }
      const pending = entry.pendingText;
      // 首段正文不受上一帧思考进度的节流影响。仅在仍有积压时按慢帧追赶，排除网络空档。
      const previous = entry.lastFrame;
      const elapsed = frameTime === undefined || !previous ? 16 : frameTime - previous.time;
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (!reduced && elapsed < 14 && pending.length < 1024 && (!pending || entry.stream.text.get().trimStart())) return;
      const budget = previous?.backlog ? elapsed : Math.min(16, elapsed);
      const end = Math.max(48, Math.ceil((pending.length * budget) / 96));
      const count = frameTime === undefined || reduced
        ? pending.length
        : end + (/[\uD800-\uDBFF]/.test(pending[end - 1]) ? 1 : 0);
      entry.lastFrame = frameTime === undefined ? null : { time: frameTime, backlog: pending.length > count };
      entry.pendingText = pending.slice(count);
      if (pending) entry.stream.text.publish(entry.stream.text.get() + pending.slice(0, count));
      let agent = entry.stream.agent.get();
      for (const [toolCallId, reasoning] of entry.pendingReasoning) {
        agent = mergeAgentEvent(agent, {
          ...reasoning,
          tool_call_id: toolCallId,
          tool_name: "agent_thinking",
          status: "running",
        });
      }
      entry.pendingReasoning.clear();
      entry.stream.agent.publish(agent);
    },
    scheduleDeltaFlush(acceptsStreamEvents) {
      if (document.hidden || entry.rafId !== null) return;
      entry.rafId = window.requestAnimationFrame((time) => {
        if (!acceptsStreamEvents()) return;
        entry.rafId = null;
        entry.flushPendingDeltas(true, time);
        if (entry.pendingText || entry.pendingReasoning.size) {
          entry.scheduleDeltaFlush(acceptsStreamEvents);
        }
      });
    },
  };
  return entry;
}

/** 按 conversationId 管理多会话并行流式状态，供 useSyncExternalStore 细粒度订阅。 */
export function createChatRunStore() {
  const runs = new Map<number, ConversationRunEntry>();
  const starting = new Set<number>();
  const listeners = new Set<() => void>();
  let statuses: Record<number, ConversationRunStatus> = {};

  function syncStatuses() {
    const next: Record<number, ConversationRunStatus> = {};
    for (const id of starting) next[id] = "running";
    for (const [id, entry] of runs) next[id] = entry.status;
    const prevKeys = Object.keys(statuses);
    const nextKeys = Object.keys(next);
    if (prevKeys.length === nextKeys.length && nextKeys.every((key) => statuses[Number(key)] === next[Number(key)])) {
      return;
    }
    statuses = next;
    listeners.forEach((notify) => notify());
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getStatuses: () => statuses,
    getRun: (conversationId: number | null) => (conversationId === null ? undefined : runs.get(conversationId)),
    isRunning: (conversationId: number | null) =>
      conversationId !== null && (starting.has(conversationId) || runs.get(conversationId)?.status === "running"),
    setStarting(conversationId: number, active: boolean) {
      const changed = active ? !starting.has(conversationId) : starting.has(conversationId);
      if (!changed) return;
      if (active) starting.add(conversationId);
      else starting.delete(conversationId);
      syncStatuses();
    },
    setRun(conversationId: number, entry: ConversationRunEntry) {
      const prev = runs.get(conversationId);
      if (prev && prev !== entry) {
        prev.cancelRaf();
        prev.abort?.();
        prev.agent?.abortRun();
      }
      runs.set(conversationId, entry);
      syncStatuses();
    },
    finishRun(conversationId: number, entry: ConversationRunEntry, unread: boolean) {
      if (runs.get(conversationId) !== entry) return;
      entry.cancelRaf();
      if (unread) {
        entry.status = "unread";
      } else {
        runs.delete(conversationId);
      }
      syncStatuses();
    },
    removeRun(conversationId: number, entry?: ConversationRunEntry) {
      const current = runs.get(conversationId);
      if (!current || (entry && current !== entry)) return;
      current.cancelRaf();
      runs.delete(conversationId);
      syncStatuses();
    },
    markRead(conversationId: number | null) {
      if (conversationId === null) return;
      const current = runs.get(conversationId);
      if (current?.status !== "unread") return;
      runs.delete(conversationId);
      syncStatuses();
    },
    abortAll() {
      starting.clear();
      for (const entry of runs.values()) {
        entry.cancelRaf();
        entry.abort?.();
        entry.agent?.abortRun();
      }
      runs.clear();
      syncStatuses();
    },
  };
}
