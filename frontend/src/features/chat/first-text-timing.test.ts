import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { startFirstTextTiming, useFirstTextFrame } from "./first-text-timing";

afterEach(() => vi.unstubAllGlobals());

it("正文解锁后只安排一帧，连续更新和终态替换不推迟计时", () => {
  const measure = vi.fn();
  const now = vi.fn(() => 12);
  vi.stubGlobal("performance", { now, measure });
  const frame = vi.fn(() => 17);
  vi.stubGlobal("requestAnimationFrame", frame);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const timing = startFirstTextTiming(2, "run");
  timing.sending();
  timing.serverTiming({ run_id: "run", session_ms: 4, context_ms: 3, memory_ms: null, retrieval_ms: null,
    model_request_ms: null, first_token_ms: 20, parallel: [] });
  now.mockReturnValue(40);
  timing.receive("正文");
  expect(measure).toHaveBeenCalledWith("tuantuan.first-text", { start: 2, end: 40, detail: expect.objectContaining({
    prepare_ms: 10, transport_queue_estimate_ms: 8, model_to_text_ms: null
  }) });
  const message = { id: -1, role: "assistant" as const, content: "正文", created_at: "" };
  timing.attach(message);
  const root = { current: document.body.appendChild(document.createElement("div")) };
  const { rerender, unmount } = renderHook(item => useFirstTextFrame(item, root, item.content), { initialProps: message });
  expect(frame).not.toHaveBeenCalled();
  root.current.innerHTML = '<div class="message-result"><div class="message-markdown">正文</div></div>';
  Object.defineProperty(root.current.querySelector(".message-markdown"), "getClientRects", { value: () => [{}] });
  rerender(message);
  expect(frame).toHaveBeenCalledOnce();
  const final = { ...message, id: 1, content: "正文结束" };
  timing.attach(final);
  rerender(final);
  expect(cancelAnimationFrame).not.toHaveBeenCalled();
  now.mockReturnValue(56);
  vi.mocked(requestAnimationFrame).mock.calls[0][0](56);
  rerender(final);
  expect(frame).toHaveBeenCalledOnce();
  expect(measure).toHaveBeenLastCalledWith("tuantuan.first-frame", { start: 2, end: 56, detail: { run_id: "run", render_ms: 16 } });
  unmount();
  root.current.remove();
});
