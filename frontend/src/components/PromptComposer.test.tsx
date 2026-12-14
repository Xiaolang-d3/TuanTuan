import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PromptComposer } from "./PromptComposer";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("换行后继续打字保留动画进度，删除换行时从当前高度收起", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const composer = (value: string) => <PromptComposer value={value} onChange={vi.fn()} onSubmit={vi.fn()}
    ariaLabel="提问" placeholder="提问" submit={{ mode: "send", label: "发送" }} />;
  const view = render(composer("a"));
  const input = view.getByRole("textbox");
  const motion = { playState: "running", effect: {}, cancel: vi.fn() };
  const animate = vi.fn(() => motion);
  Object.defineProperties(input, {
    scrollHeight: { get: () => (input as HTMLTextAreaElement).value.includes("\n") ? 80 : 40 },
    offsetHeight: { value: 56 }, animate: { value: animate }
  });
  const frame = () => act(() => vi.advanceTimersToNextFrame());
  frame();
  view.rerender(composer("a\nb"));
  frame();
  view.rerender(composer("a\nbc"));
  frame();
  expect(animate).toHaveBeenCalledTimes(1);
  expect(motion.cancel).not.toHaveBeenCalled();
  view.rerender(composer("a"));
  frame();
  expect(animate).toHaveBeenLastCalledWith([expect.objectContaining({ height: "56px" }), expect.objectContaining({ height: "40px" })], expect.objectContaining({ duration: 160 }));
});
