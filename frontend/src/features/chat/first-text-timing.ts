import { useLayoutEffect, useRef, type RefObject } from "react";
import type { ChatMessage } from "./types";

type ServerTiming = {
  run_id: string;
  session_ms: number | null;
  context_ms: number | null;
  memory_ms: number | null;
  retrieval_ms: number | null;
  model_request_ms: number | null;
  first_token_ms: number | null;
  parallel: string[];
};

// 临时消息和持久化快照共享一次计时，不向消息模型、持久化或下一轮请求写入诊断数据。
const pending = new WeakMap<ChatMessage, ReturnType<typeof startFirstTextTiming>>();

/** 从提交到首段正文的本地计时。每次请求独立，start 为浏览器单调时间，runId 仅用于匹配本轮事件。 */
export function startFirstTextTiming(start: number, runId: string) {
  let sent: number | undefined;
  let arrived: number | undefined;
  let displayed = false;
  let server: ServerTiming | undefined;
  const timing = {
    attach(message: ChatMessage) { pending.set(message, timing); },
    sending() { sent ??= performance.now(); },
    serverTiming(value: ServerTiming | null) {
      if (server || value?.run_id !== runId) return;
      const durations = [value.session_ms, value.context_ms, value.memory_ms, value.retrieval_ms,
        value.model_request_ms, value.first_token_ms];
      if (!durations.every(ms => ms === null || (Number.isFinite(ms) && ms >= 0))) return;
      if (!Array.isArray(value.parallel) || !value.parallel.every(key =>
        ["session_ms", "context_ms", "memory_ms", "retrieval_ms"].includes(key))) return;
      server = value;
    },
    receive(text: string) {
      if (arrived !== undefined || !/\S/.test(text)) return;
      arrived = performance.now();
      const first = server?.first_token_ms ?? null;
      const model = server?.model_request_ms ?? null;
      // 两端只交换相对时长。残差还包含排队、序列化和事件分发，不能当作纯网络耗时。
      const transit = sent !== undefined && first !== null ? arrived - sent - first : null;
      performance.clearMeasures?.("tuantuan.first-text");
      performance.measure?.("tuantuan.first-text", { start, end: arrived, detail: {
        run_id: runId, prepare_ms: sent === undefined ? null : sent - start,
        transport_queue_estimate_ms: transit !== null && transit >= 0 ? transit : null,
        session_ms: server?.session_ms ?? null, context_ms: server?.context_ms ?? null,
        memory_ms: server?.memory_ms ?? null, retrieval_ms: server?.retrieval_ms ?? null,
        parallel: server?.parallel ?? [], model_request_ms: model, first_token_ms: first,
        model_to_text_ms: first !== null && model !== null && first >= model ? first - model : null
      } });
    },
    get waitingForPaint() { return arrived !== undefined && !displayed; },
    paint() {
      if (arrived === undefined || displayed) return;
      displayed = true;
      const end = performance.now();
      performance.clearMeasures?.("tuantuan.first-frame");
      performance.measure?.("tuantuan.first-frame", { start, end, detail: { run_id: runId, render_ms: end - arrived } });
    }
  };
  return timing;
}

/** 在正文提交后的首次可绘制帧记录显示时间近似值。卸载或被终态快照替换时取消旧回调。 */
export function useFirstTextFrame(message: ChatMessage | undefined, root: RefObject<HTMLElement | null>, content: string | undefined) {
  const timing = message && pending.get(message);
  const frame = useRef<number | null>(null);
  useLayoutEffect(() => {
    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [timing]);
  // 草稿解除隐藏时正文可能没变。每次提交检查一次，但连续增量不能取消已经排好的第一帧。
  useLayoutEffect(() => {
    if (!timing?.waitingForPaint || !content || frame.current !== null) return;
    const selector = ".message-result .message-markdown, .message-image-output .message-markdown";
    if (!root.current?.querySelector(selector)?.textContent?.trim()) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      const body = root.current?.querySelector(selector);
      if (body?.textContent?.trim() && body.getClientRects().length) timing.paint();
    });
  });
}
