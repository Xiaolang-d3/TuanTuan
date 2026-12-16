import { createAssistantStream } from "./assistantStream";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useConversationScroll } from "./useConversationScroll";
import type { ChatMessage } from "./types";
const message = (id: number, content = "内容"): ChatMessage => ({ id, content, role: "assistant", created_at: "2026-10-08T00:00:00Z" });
function Harness({ id = 1, messages }: { id?: number; messages: ChatMessage[] }) {
  const scroll = useConversationScroll(id, messages);
  return <><div data-testid="viewport" ref={scroll.viewportRef} onScroll={scroll.onScroll}><div ref={scroll.contentRef}>{messages.map((item) => <p key={item.id}>{item.content}</p>)}</div></div>{scroll.away ? <button onClick={scroll.jumpToLatest}>{scroll.unread ? "有新内容" : "回到最新"}</button> : null}</>;
}
beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it("离开底部时流式正文不改变消息引用也会显示未读", () => {
  const stream = createAssistantStream(-1, "2026-10-08T00:00:00Z");
  render(<Harness messages={[stream.message]} />);
  const viewport = screen.getByTestId("viewport");
  Object.defineProperties(viewport, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } });
  viewport.scrollTop = 120;
  fireEvent.scroll(viewport);
  act(() => stream.text.publish("新内容"));
  expect(screen.getByText("有新内容")).toBeVisible();
  expect(viewport.scrollTop).toBe(120);
});

it("preserves reading during streaming, marks updates, then resumes following", () => {
  const view = render(<Harness messages={[message(1)]} />);
  const viewport = screen.getByTestId("viewport");
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 });
  Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 });
  viewport.scrollTop = 100;
  fireEvent.scroll(viewport);
  view.rerender(<Harness messages={[message(1, "追加输出")]} />);
  expect(viewport.scrollTop).toBe(100);
  fireEvent.click(screen.getByRole("button", { name: "有新内容" }));
  expect(viewport.scrollTop).toBe(1000);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  Object.defineProperty(viewport, "scrollHeight", { value: 1200 });
  view.rerender(<Harness messages={[message(1, "继续输出")]} />);
  expect(viewport.scrollTop).toBe(1200);
});
it("preserves position for older history and resets when switching conversations", () => {
  const view = render(<Harness messages={[message(2)]} />);
  const viewport = screen.getByTestId("viewport");
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 });
  Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 });
  view.rerender(<Harness messages={[message(2)]} />);
  viewport.scrollTop = 100;
  fireEvent.scroll(viewport);
  Object.defineProperty(viewport, "scrollHeight", { value: 1300 });
  view.rerender(<Harness messages={[message(1), message(2)]} />);
  expect(viewport.scrollTop).toBe(400);
  expect(screen.getByRole("button", { name: "回到最新" })).toBeInTheDocument();
  view.rerender(<Harness id={2} messages={[message(3)]} />);
  expect(viewport.scrollTop).toBe(1300);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  view.rerender(<Harness messages={[message(1), message(2)]} />);
  expect(viewport.scrollTop).toBe(400);
});

it("detects updates in earlier messages without JSON.stringify when scrolled away", () => {
  const view = render(<Harness messages={[message(1, "旧内容"), message(2, "第二条")]} />);
  const viewport = screen.getByTestId("viewport");
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 });
  Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 });
  viewport.scrollTop = 100;
  fireEvent.scroll(viewport);
  view.rerender(<Harness messages={[message(1, "更新后的第一条"), message(2, "第二条")]} />);
  expect(screen.getByRole("button", { name: "有新内容" })).toBeInTheDocument();
});

it("切回已浏览会话时恢复位置，回到最新后不再恢复旧位置", () => {
  const view = render(<Harness messages={[message(1)]} />);
  const viewport = screen.getByTestId("viewport");
  Object.defineProperty(viewport, "scrollHeight", { value: 1200 });
  Object.defineProperty(viewport, "clientHeight", { value: 400 });
  viewport.scrollTop = 270;
  fireEvent.scroll(viewport);
  view.rerender(<Harness id={2} messages={[message(2)]} />);
  view.rerender(<Harness id={1} messages={[]} />);
  view.rerender(<Harness id={1} messages={[message(1)]} />);
  expect(viewport.scrollTop).toBe(270);
  fireEvent.click(screen.getByText("回到最新"));
  view.rerender(<Harness id={2} messages={[message(2)]} />);
  view.rerender(<Harness id={1} messages={[message(1)]} />);
  expect(viewport.scrollTop).toBe(1200);
});

it("切换到仍在加载的历史会话时隐藏上一会话的未读提示", () => {
  const view = render(<Harness messages={[message(1)]} />);
  const viewport = screen.getByTestId("viewport");
  Object.defineProperties(viewport, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } });
  viewport.scrollTop = 100;
  fireEvent.scroll(viewport);
  view.rerender(<Harness id={2} messages={[message(2)]} />);
  viewport.scrollTop = 350;
  fireEvent.scroll(viewport);
  view.rerender(<Harness id={2} messages={[message(2, "继续")]} />);
  expect(screen.getByText("有新内容")).toBeVisible();
  view.rerender(<Harness messages={[]} />);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(<Harness messages={[message(1)]} />);
  expect(viewport.scrollTop).toBe(100);
  expect(screen.getByText("回到最新")).toBeVisible();
});

it("轻微上滚暂停跟随，回到底部后继续跟随", () => {
  const view = render(<Harness messages={[message(1)]} />);
  const viewport = screen.getByTestId("viewport");
  Object.defineProperties(viewport, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } });
  viewport.scrollTop = 776;
  fireEvent.scroll(viewport);
  view.rerender(<Harness messages={[message(1, "继续")]} />);
  expect(viewport.scrollTop).toBe(776);
  expect(screen.getByText("有新内容")).toBeVisible();
  viewport.scrollTop = 799.5;
  fireEvent.scroll(viewport);
  expect(screen.queryByRole("button")).toBeNull();
});

it("平滑跳转到原底部时补上途中新增的正文", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const view = render(<Harness messages={[message(1)]} />);
  const viewport = screen.getByTestId("viewport");
  Object.defineProperties(viewport, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { value: 200 } });
  viewport.scrollTo = vi.fn();
  viewport.scrollTop = 100;
  fireEvent.scroll(viewport);
  fireEvent.click(screen.getByText("回到最新"));
  Object.defineProperty(viewport, "scrollHeight", { value: 1300 });
  view.rerender(<Harness messages={[message(1, "继续")]} />);
  viewport.scrollTop = 800;
  fireEvent.scroll(viewport);
  expect(viewport.scrollTop).toBe(1300);
  expect(screen.queryByRole("button")).toBeNull();
});

it("减少动画时直接跳到最新", () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" }));
  render(<Harness messages={[message(1)]} />);
  const viewport = screen.getByTestId("viewport");
  Object.defineProperties(viewport, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } });
  viewport.scrollTo = vi.fn();
  fireEvent.scroll(viewport);
  fireEvent.click(screen.getByText("回到最新"));
  expect(viewport.scrollTo).not.toHaveBeenCalled();
  expect(viewport.scrollTop).toBe(1000);
});

it("smooths only explicit jumps and lets the reader interrupt before reaching the bottom", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const view = render(<Harness messages={[message(1)]} />);
  const viewport = screen.getByTestId("viewport");
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1200 });
  Object.defineProperty(viewport, "clientHeight", { value: 400 });
  viewport.scrollTo = vi.fn();
  viewport.scrollTop = 100;
  fireEvent.scroll(viewport);
  fireEvent.click(screen.getByText("回到最新"));
  expect(viewport.scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: "smooth" });
  viewport.scrollTop = 320;
  fireEvent.scroll(viewport);
  view.rerender(<Harness messages={[message(1, "继续")]} />);
  expect(viewport.scrollTop).toBe(320);
  expect(screen.getByText("有新内容")).toBeVisible();
  viewport.scrollTop = 220;
  fireEvent.scroll(viewport);
  Object.defineProperty(viewport, "scrollHeight", { value: 1500 });
  viewport.scrollTop = 800;
  fireEvent.scroll(viewport);
  expect(viewport.scrollTop).toBe(800);
  expect(screen.getByText("有新内容")).toBeVisible();
});
