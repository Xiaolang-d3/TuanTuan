import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatThreadSearchBar } from "./ChatThreadSearchBar";

afterEach(() => cleanup());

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
