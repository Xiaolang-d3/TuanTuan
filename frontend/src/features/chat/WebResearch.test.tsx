import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useWorkspacePanels } from "../../components/chat-workspace/useWorkspacePanels";
import { MarkdownContent } from "./ChatMarkdown";
import { ResearchPanel, RunProcess, webSourcesFromAgent } from "./MessagePresentation";
import { WebAnswerLinks, citedWebLinks } from "./WebAnswerLinks";
import type { AgentRunResult } from "./types";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const search = { round: 1, tool_call_id: "lookup", tool_name: "search_public_web", status: "running",
  message: "正在检索", data: { arguments: { query: "开放时间" } } };
const run: AgentRunResult = { provider: "test", platform: "local", rounds: 1, status: "done", events: [search] };
const page = "https://example.org/guide";
const first = { url: page + "#hours", title: "时间", snippet: "搜索服务概括" };
const second = { url: page + "#fees", title: "费用", evidence_excerpt: "入馆免费。" };

it("实时显示检索步骤、关键词、已获来源数和当前调用耗时", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:05Z"));
  render(<RunProcess streaming agent={{ ...run, events: [
    { ...search, status: "done", data: { sources: [first, first] } },
    { ...search, tool_call_id: "again", started_at: "2026-01-01T00:00:02Z" },
  ] }} />);
  expect(screen.getByRole("status")).toHaveTextContent(/正在检索.*开放时间.*1 个来源/);
  expect(screen.getByText("3 秒")).toBeVisible();
  expect(screen.getByTitle("本次检索耗时")).toHaveTextContent("3 秒");
});

it("按调用回看关键词、实际数量及耗时，旧记录无耗时不推算", () => {
  render(<RunProcess streaming={false} agent={{ ...run, events: [search,
    { ...search, status: "done", message: "检索结束", duration_ms: 1250, data: { source_count: 2 } },
    { ...search, tool_call_id: "old", status: "failed", message: "超时", data: { query: "费用", source_count: 0 } },
  ] }} />);
  fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
  const rows = within(screen.getByRole("list", { name: "任务过程" })).getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveTextContent(/检索结束.*开放时间.*2 个来源.*1.3 秒/);
  expect(rows[1]).toHaveTextContent(/超时.*费用.*0 个来源/);
  expect(rows[1]).not.toHaveTextContent("秒");
});

it("相同网址合并保留原文，正文按精确片段定位且不重复展示摘要，重复引用共用编号", () => {
  const sources = webSourcesFromAgent({ ...run, events: [{ ...search, status: "done", data: { sources: [
    first, second, { ...first, evidence_excerpt: "九点开馆。" },
  ] } }] });
  const content = `[甲](${second.url}) [乙](${first.url}) [丙](${second.url})`;
  const links = citedWebLinks(content, sources);
  expect(links.map(link => link.index)).toEqual([1, 0]);
  expect(sources[0].evidence_excerpt).toBe("九点开馆。");
  const open = vi.fn();
  render(<><MarkdownContent sources={sources} onOpenSource={open}>{content}</MarkdownContent>
    <WebAnswerLinks links={links} last={false} partial={false} /></>);
  const citations = screen.getAllByRole("link", { name: "来源 2：费用" });
  expect(citations).toHaveLength(2);
  fireEvent.click(citations[1]);
  expect(open).toHaveBeenCalledWith(1);
  fireEvent.click(screen.getByRole("link", { name: "来源 1：时间" }));
  expect(open).toHaveBeenLastCalledWith(0);
  expect(screen.queryByText("九点开馆。")).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "回答中的链接" })).not.toBeInTheDocument();
});

it("仅高亮所选原文，摘要标明性质，无匹配也保留原网页", () => {
  const props = { open: true, sources: [first, second, { url: page, title: "指南", snippet: "概括", content: "未匹配的页面开头" }], streaming: false, onClose: vi.fn() };
  const view = render(<ResearchPanel {...props} selectedSource={1} />);
  expect(screen.getByText("入馆免费。").tagName).toBe("MARK");
  expect(screen.getByRole("link", { name: "费用" })).toHaveAttribute("aria-current", "true");
  view.rerender(<ResearchPanel {...props} selectedSource={0} />);
  expect(screen.getByText(/仅有搜索摘要/)).toBeVisible();
  expect(view.container.querySelector("mark")).toBeNull();
  view.rerender(<ResearchPanel {...props} selectedSource={2} />);
  expect(screen.getByRole("link", { name: "指南" })).toHaveAttribute("href", page);
  expect(screen.queryByText(/仅有搜索摘要/)).toBeNull();
  expect(screen.getByText(/未定位到原文段落/)).toBeVisible();
});

function Drawer() {
  const panels = useWorkspacePanels({ chatInputRef: { current: null }, messages: [], currentConversationId: 1, pendingAttachments: [] });
  return <><MarkdownContent sources={[first]} onOpenSource={index => panels.openResearchDetails(run, [first], index)}>
    {`[甲](${first.url}) [乙](${first.url})`}
  </MarkdownContent><ResearchPanel {...panels.activeResearch} open={panels.researchPanelOpen} streaming={false} onClose={() => panels.closeResearchDetails()} /></>;
}

it("触屏关闭抽屉后回到第二个引用，不自动弹出悬浮预览", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  render(<Drawer />);
  const link = screen.getAllByRole("link")[1];
  fireEvent.click(link);
  expect(screen.getByRole("button", { name: "关闭来源详情" })).toHaveFocus();
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(link).toHaveFocus());
  expect(screen.queryByRole("tooltip")).toBeNull();
});
