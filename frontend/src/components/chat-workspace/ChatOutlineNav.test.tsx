import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatOutlineNav } from "./ChatOutlineNav";

afterEach(() => cleanup());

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
