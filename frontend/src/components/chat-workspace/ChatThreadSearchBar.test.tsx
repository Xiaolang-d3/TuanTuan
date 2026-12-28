import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatThreadSearchBar } from "./ChatThreadSearchBar";

afterEach(() => cleanup());

it("屏外列表逐项匹配，跨行代码只计一次，行内格式不打断搜索", () => {
  const content = document.createElement("div");
  const messages = [{ id: 1, role: "assistant" as const, created_at: "",
    content: "- 预算甲\n- 预算乙\n- 预算丙\n\n~~~js\n预算\n\n预算\n~~~\n\n预**算**明细" }];
  const reveal = vi.fn();
  render(<ChatThreadSearchBar open contentRef={{ current: content }} messages={messages}
    messageCount={1} reveal={reveal} onClose={vi.fn()} />);
  const input = screen.getByRole("searchbox");
  fireEvent.change(input, { target: { value: "预算" } });
  expect(screen.getByText("1 / 5")).toBeVisible();
  fireEvent.change(input, { target: { value: "预算明细" } });
  expect(screen.getByText("1 / 1")).toBeVisible();
});

it("finds matches across messages, navigates next/prev, and cleans highlight on close", () => {
  const content = document.createElement("div");
  content.innerHTML = [
    '<div class="message user"><div class="message-content"><p class="message-dialog">上海迪士尼门票怎么买？</p></div></div>',
    '<div class="message assistant"><div class="message-content"><p>推荐提前购买上海迪士尼早享卡。</p><p>第二条普通段落。</p></div></div>'
  ].join("");
  const paragraphs = Array.from(content.querySelectorAll("p"));
  paragraphs.forEach((p) => { p.scrollIntoView = vi.fn(); });
  const onClose = vi.fn();

  const { rerender } = render(
    <ChatThreadSearchBar open contentRef={{ current: content }} messageCount={2} onClose={onClose} />
  );

  const input = screen.getByRole("searchbox", { name: "在当前对话中查找" });
  fireEvent.change(input, { target: { value: "迪士尼" } });
  expect(screen.getByText("1 / 2")).toBeVisible();
  expect(paragraphs[0]).toHaveClass("is-search-match-active");
  expect(paragraphs[0].scrollIntoView).toHaveBeenCalled();

  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByText("2 / 2")).toBeVisible();
  expect(paragraphs[0]).not.toHaveClass("is-search-match-active");
  expect(paragraphs[1]).toHaveClass("is-search-match-active");

  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(screen.getByText("1 / 2")).toBeVisible();
  expect(paragraphs[0]).toHaveClass("is-search-match-active");

  fireEvent.keyDown(input, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();

  rerender(<ChatThreadSearchBar open={false} contentRef={{ current: content }} messageCount={2} onClose={onClose} />);
  expect(paragraphs[0]).not.toHaveClass("is-search-match-active");
});

it("offers loading full history inside search when older messages exist", () => {
  const content = document.createElement("div");
  const onLoadAll = vi.fn().mockResolvedValue(undefined);
  render(
    <ChatThreadSearchBar
      open
      contentRef={{ current: content }}
      messageCount={2}
      hiddenCount={15}
      onLoadAll={onLoadAll}
      onClose={vi.fn()}
    />
  );
  const button = screen.getByRole("button", { name: "加载全部历史以搜索完整对话" });
  expect(button).toHaveTextContent("加载全部 (+15)");
  fireEvent.click(button);
  expect(onLoadAll).toHaveBeenCalledOnce();
});
