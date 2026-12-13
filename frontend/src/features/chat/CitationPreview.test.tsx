import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownContent } from "./ChatMarkdown";

afterEach(cleanup);

const source = {
  title: "用餐时间表", url: "https://www.example.com/guide", published_at: "2026-12-01T09:00:00Z",
  snippet: "  ", content: "早餐从七点开始。"
};

it("keeps ordinary Markdown links readable when there is no source list", () => {
  render(<MarkdownContent>{`[下载页面](${source.url})`}</MarkdownContent>);
  expect(screen.getByRole("link", { name: "下载页面" })).not.toHaveClass("md-citation");
});

it("describes a focused citation and dismisses its preview with Escape", () => {
  render(<MarkdownContent sources={[source]}>{`[参考](${source.url})`}</MarkdownContent>);
  const link = screen.getByRole("link", { name: "来源 1：用餐时间表" });
  fireEvent.focus(link);
  expect(link).toHaveAccessibleDescription(/早餐从七点开始/);
  expect(screen.getByRole("tooltip")).toHaveTextContent("网页");
  fireEvent.keyDown(link, { key: "Escape" });
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  expect(link).not.toHaveAttribute("aria-describedby");
});

it("restores focus to the citation before opening details from its preview", () => {
  const open = vi.fn(() => document.activeElement);
  render(<MarkdownContent sources={[source]} onOpenSource={open}>{`[参考](${source.url})`}</MarkdownContent>);
  const link = screen.getByRole("link");
  fireEvent.mouseEnter(link);
  fireEvent.click(screen.getByRole("button", { name: "查看完整来源" }));
  expect(open).toHaveReturnedWith(link);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
});

it("uses the matched source number and publication date in reordered excerpts", () => {
  const content = "```cards\n" + JSON.stringify({ layout: "sources", items: [
    { title: source.title, summary: source.content, sourceUrl: `${source.url}/#time` }
  ] }) + "\n```";
  render(<MarkdownContent sources={[{ title: "地图", url: "https://map.example" }, source]}>{content}</MarkdownContent>);
  const row = within(screen.getByRole("listitem"));
  expect(row.getByRole("link", { name: /来源 2.*用餐时间表/ })).toHaveAttribute("href", source.url);
  expect(row.getByText("2026-12-01")).toBeVisible();
  expect(row.getByText("网页")).toBeVisible();
});
