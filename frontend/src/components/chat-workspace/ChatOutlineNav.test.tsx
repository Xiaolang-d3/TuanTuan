import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatOutlineNav } from "./ChatOutlineNav";

afterEach(() => cleanup());

it("按完整提问筛选，前后跳转跳过不匹配的轮次", () => {
  const content = document.createElement("div");
  content.innerHTML = ["API 入门", "其它", "长".repeat(110) + "Api 示例"].map(text =>
    `<div class="message user"><p class="message-dialog">${text}</p></div>`).join("");
  const rows = content.querySelectorAll<HTMLElement>(".message");
  rows.forEach((row, index) => {
    row.scrollIntoView = vi.fn();
    row.getBoundingClientRect = () => new DOMRect(0, index * 200, 320, 200);
  });
  render(<ChatOutlineNav viewportRef={{ current: document.createElement("div") }} contentRef={{ current: content }}
    messageCount={3} busy={false} />);
  const input = screen.getByRole("searchbox", { name: "筛选历史提问" });
  fireEvent.change(input, { target: { value: " api " } });
  expect(screen.queryByText("其它")).toBeNull();
  expect(screen.getByText(/Api 示例/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "下一轮" }));
  expect(rows[2].scrollIntoView).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "上一轮" }));
  expect(rows[0].scrollIntoView).toHaveBeenCalledOnce();
  fireEvent.change(input, { target: { value: "没有匹配" } });
  expect(screen.getByText("已加载的提问中没有匹配项")).toBeVisible();
  expect(screen.getByRole("button", { name: "下一轮" })).toBeDisabled();
});

it("在虚拟列表中筛选收藏后定位原消息并回到先前位置", () => {
  const viewport = document.createElement("div");
  viewport.innerHTML = '<div data-message-id="1"></div>';
  const messages = Array.from({ length: 70 }, (_, index) => ({
    id: index + 1, role: "user" as const, created_at: "2026-01-01", content: `历史提问 ${index + 1}`,
  }));
  const reveal = vi.fn();
  render(<ChatOutlineNav viewportRef={{ current: viewport }} contentRef={{ current: viewport }}
    messages={messages} reveal={reveal} messageCount={70} busy={false} />);
  fireEvent.focus(screen.getByRole("navigation", { name: "对话导航" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "提问 7" } });
  fireEvent.click(screen.getByRole("button", { name: "收藏：历史提问 70" }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "star" } });
  expect(screen.queryByText("历史提问 7")).toBeNull();
  fireEvent.click(screen.getByText("历史提问 70"));
  expect(reveal).toHaveBeenCalledWith(70, expect.any(Function));
  fireEvent.click(screen.getByText("回到原处"));
  expect(reveal).toHaveBeenLastCalledWith(1, expect.any(Function));
  fireEvent.click(screen.getByRole("button", { name: "取消收藏：历史提问 70" }));
});

it("stays hidden when reply is short or has fewer than 3 outline entries", () => {
  const viewport = document.createElement("div");
  const content = document.createElement("div");
  content.innerHTML = '<div class="message assistant"><div class="message-markdown"><h2>一</h2><h2>二</h2></div></div>';
  Object.defineProperty(content.querySelector(".message.assistant")!, "scrollHeight", { value: 900 });

  render(
    <ChatOutlineNav
      viewportRef={{ current: viewport }}
      contentRef={{ current: content }}
      messageCount={2}
      busy={false}
    />
  );
  expect(screen.queryByRole("navigation", { name: "回答大纲" })).not.toBeInTheDocument();
});

it("renders outline entries for tall structured replies and scrolls smoothly on click", () => {
  const viewport = document.createElement("div");
  const content = document.createElement("div");
  content.innerHTML = [
    '<div class="message assistant"><div class="message-markdown">',
    "<h2>行前准备</h2>",
    "<h3>早享卡选择</h3>",
    '<section data-testid="chat-timeline"><header class="chat-timeline-header"><strong>推荐动线</strong></header></section>',
    "</div></div>"
  ].join("");
  const msg = content.querySelector<HTMLElement>(".message.assistant")!;
  Object.defineProperty(msg, "scrollHeight", { value: 1100 });
  const target = content.querySelector<HTMLElement>("h3")!;
  target.scrollIntoView = vi.fn();

  render(
    <ChatOutlineNav
      viewportRef={{ current: viewport }}
      contentRef={{ current: content }}
      messageCount={2}
      busy={false}
    />
  );

  const nav = screen.getByRole("navigation", { name: "回答大纲" });
  expect(nav).toHaveTextContent("行前准备");
  expect(nav).toHaveTextContent("早享卡选择");
  expect(nav).toHaveTextContent("推荐动线");
  const ticks = nav.querySelectorAll(".chat-outline-tick");
  expect(ticks).toHaveLength(3);
  expect(nav.querySelectorAll(".chat-outline-tick.is-active")).toHaveLength(1);

  fireEvent.click(screen.getByRole("button", { name: "早享卡选择" }));
  expect(target.scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
  expect(ticks[1]).toHaveClass("is-active");
  expect(ticks[0]).not.toHaveClass("is-active");
});

it("列出历史问题、图片节点并按需加载更早消息", () => {
  const viewport = document.createElement("div");
  const content = document.createElement("div");
  content.innerHTML = [
    '<div class="message user"><p class="message-dialog">项目目标</p></div><div class="message assistant"></div>',
    '<div class="message user"><p class="message-dialog">画一张图</p></div><div class="message assistant" data-turn-kind="图片"></div>'
  ].join("");
  const target = content.querySelectorAll<HTMLElement>(".message.user")[1];
  target.scrollIntoView = vi.fn();
  const more = vi.fn();
  render(<ChatOutlineNav viewportRef={{ current: viewport }} contentRef={{ current: content }}
    messageCount={4} busy={false} onLoadMore={more} />);
  fireEvent.click(screen.getByRole("button", { name: "加载更早的提问" }));
  expect(more).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "图片 · 画一张图" }));
  expect(target.scrollIntoView).toHaveBeenCalledOnce();
});
