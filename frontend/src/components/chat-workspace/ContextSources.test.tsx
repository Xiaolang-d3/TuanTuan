import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentRunResult, ChatContextOptions, ChatMessage } from "../../features/chat/types";
import { ContextSources } from "./ContextSources";

afterEach(cleanup);

const title = "市图书馆明年将增设 12 个阅读空间";
const first = { title, url: "https://city.example/plan#p1", snippet: "新版计划", published_at: "2026-12-01T23:30:00Z" };
const citationId = `e_${"a".repeat(32)}`;
const second = { title: `${title} - 每日新闻`, url: "https://news.example/42", snippet: "面向所有市民" };
const agent: AgentRunResult = {
  provider: "test", platform: "local", rounds: 1, status: "done",
  events: [{ round: 1, tool_call_id: "lookup", tool_name: "search_public_web", status: "done", message: "完成",
    data: { sources: [first, second, { ...first, evidence_excerpt: "图书馆将延长开放时间。" },
      { title: title.replace("12", "13"), url: "https://city.example/update" },
      { title: "无效链接", url: "javascript:alert(1)" }] } }],
  evidence: [{ citation_id: citationId, source_kind: "library", source_id: 1, title: "预算.pdf", block_id: "b1",
    source_revision: "v1", locator: { kind: "pdf_page", page: 8 }, excerpt: "经费已批复。", excerpt_hash: "h1" }],
};

it("沿用准确的原文和网址，归拢同题报道并保留各自链接，数字不同的标题分开列出", () => {
  render(<ContextSources agent={agent} />);
  const link = screen.getByRole("link", { name: title });
  expect(link).toHaveAttribute("href", first.url);
  expect(link).toHaveAttribute("target", "_blank");
  expect(link.getAttribute("rel")).toContain("noreferrer");
  expect(screen.queryByText("无效链接")).toBeNull();
  expect(screen.getByRole("link", { name: /13 个/ })).toBeVisible();
  const related = screen.getByText(/相似报道/);
  expect(screen.getByText(second.title)).not.toBeVisible();
  fireEvent.click(related);
  expect(screen.getByRole("link", { name: second.title })).toHaveAttribute("href", second.url);
  expect(screen.getAllByRole("link")).toHaveLength(3);
  fireEvent.click(screen.getByText("原文摘录"));
  expect(screen.getByText("图书馆将延长开放时间。")).toBeVisible();
});

it("先搜索组内网页，再按类别筛选，Esc 清空关键词后保留筛选和焦点", () => {
  render(<ContextSources agent={agent} memory={<p>关注阅读</p>} memoryCount={1} />);
  const input = screen.getByRole("searchbox", { name: "搜索网页和资料" });
  fireEvent.change(input, { target: { value: " NEWS.example " } });
  expect(screen.getByRole("link", { name: second.title })).toBeVisible();
  expect(screen.queryByText("关注阅读")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /资料/ }));
  expect(screen.getByText(/没有匹配/)).toBeVisible();
  input.focus();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.getByRole("button", { name: /资料/ })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByText(/第 8 页/)).toBeVisible();
  fireEvent.change(input, { target: { value: "已批复" } });
  expect(screen.getByText("预算.pdf")).toBeVisible();
  fireEvent.click(screen.getByText("资料摘录"));
  expect(screen.getByText("经费已批复。")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /记忆/ }));
  expect(screen.getByText("关注阅读")).toBeVisible();
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.queryByText("预算.pdf")).toBeNull();
});

it("切换回答后，已不存在的来源分类不会挡住新的资料", () => {
  const view = render(<ContextSources agent={agent} />);
  fireEvent.click(screen.getByRole("button", { name: /联网/ }));
  view.rerender(<ContextSources agent={{ ...agent, events: [] }} />);
  expect(screen.getByText("预算.pdf")).toBeVisible();
});

it("同一报道带有频道与站点两段署名时仍保留两个出处", () => {
  const headline = "无畏契约电竞赛事首次开启城市巡回模式，2026无畏巡回计划启动";
  const event = { ...agent.events[0], data: { sources: [
    { ...first, title: `${headline}_新浪财经_新浪网` }, { ...second, title: `${headline}_腾讯新闻` }
  ] } };
  render(<ContextSources agent={{ ...agent, events: [event] }} />);
  fireEvent.click(screen.getByText("另有 1 条相似报道"));
  expect(screen.getAllByRole("link")).toHaveLength(2);
});

const answer: ChatMessage = { id: 42, role: "assistant", created_at: "2026-12-12", content:
  `参见[报道](<${second.url}>)和预算 [[cite:${citationId}]]。示例：\`[链接](${first.url})\`` };
const options: ChatContextOptions = { pause_memory: true, compact: false, excluded_turns: [4], excluded_attachments: [] };

it("逐项标注发布日期和正文引用，折叠的同题报道独立判断，排除代码和图片", () => {
  const view = render(<ContextSources agent={agent} answer={answer} />);
  expect(screen.getByText(/2026-12-01/)).toBeVisible();
  expect(screen.getByText(title).parentElement).toHaveTextContent("正文未引用");
  fireEvent.click(screen.getByText(/相似报道/));
  expect(screen.getByText(second.title).parentElement).toHaveTextContent("发布日期未知");
  expect(screen.getByText(second.title).parentElement).toHaveTextContent("正文已引用");
  expect(screen.getByText("预算.pdf").parentElement).toHaveTextContent("正文已引用");
  view.rerender(<ContextSources agent={agent} answer={{ ...answer,
    content: `![图片](${second.url})\n\n~~~\n[[cite:${citationId}]]\n~~~\n\n[计划](https://city.example/plan/)` }} />);
  expect(screen.getByText(title).parentElement).toHaveTextContent("正文已引用");
  expect(screen.getByText(second.title).parentElement).toHaveTextContent("正文未引用");
  expect(screen.getByText("预算.pdf").parentElement).toHaveTextContent("正文未引用");
});

it("按原始网址和证据 ID 切换下轮引用，保留其他消息和会话的选择及设置", () => {
  const change = vi.fn();
  const props = { agent, answer, conversationId: 7, options, change };
  const web = { kind: "web", conversation_id: 7, message_id: 42, source_id: first.url } as const;
  const document = { ...web, kind: "document", source_id: citationId } as const;
  const others = [{ ...web, message_id: 40 }, { ...web, conversation_id: 8 }];
  const view = render(<ContextSources {...props} />);
  fireEvent.click(screen.getByRole("button", { name: `下轮引用 ${title}`, pressed: false }));
  expect(change).toHaveBeenLastCalledWith({ ...options, references: [web] }, expect.stringContaining("加入"));
  view.rerender(<ContextSources {...props} options={{ ...options, references: [...others, web] }} />);
  fireEvent.click(screen.getByRole("button", { name: `下轮引用 ${title}`, pressed: true }));
  expect(change).toHaveBeenLastCalledWith({ ...options, references: others }, expect.stringContaining("移除"));
  view.rerender(<ContextSources {...props} options={{ ...options, references: others }} />);
  fireEvent.click(screen.getByRole("button", { name: "下轮引用 预算.pdf", pressed: false }));
  expect(change).toHaveBeenLastCalledWith({ ...options, references: [...others, document] }, expect.stringContaining("加入"));
});

it("引用满 20 条后只能移除已选来源", () => {
  const references = Array.from({ length: 20 }, (_, i) => ({ kind: "web" as const, conversation_id: 7, message_id: 42 + i, source_id: first.url }));
  render(<ContextSources agent={agent} answer={answer} conversationId={7} options={{ ...options, references }} change={vi.fn()} />);
  expect(screen.getByRole("button", { name: `下轮引用 ${title}` })).toBeEnabled();
  expect(screen.getByRole("button", { name: "下轮引用 预算.pdf" })).toBeDisabled();
});

it("没有已保存的回答时不能加入下轮引用", () => {
  render(<ContextSources agent={agent} conversationId={7} options={options} change={vi.fn()} />);
  expect(screen.queryByRole("button", { name: /下轮引用/ })).toBeNull();
});

it("没有来源时说明状态，不显示不可用的搜索框", () => {
  render(<ContextSources agent={{ ...agent, events: [], evidence: [] }} />);
  expect(screen.getByRole("status")).toHaveTextContent(/没有记录/);
  expect(screen.queryByRole("searchbox")).toBeNull();
});
