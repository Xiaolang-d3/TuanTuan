import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QuickReplyContext } from "../../components/ChatWorkspaceChoices";
import { RunProcess } from "./MessagePresentation";
import { WebAnswerLinks, citedWebLinks } from "./WebAnswerLinks";
import { webSourceLabel } from "./webSourceLabel";

afterEach(cleanup);

it.each([
  ["https://www.sketchup.com/download", "下载中心", "官方网站"],
  ["https://item.jd.com.example.org/123.html", "京东官网", "网页"],
  ["https://search.jd.com/Search?keyword=abc", "搜索结果", "网页"],
  ["https://detail.tmall.com/item.htm", "商品详情", "网页"],
  ["https://item.taobao.com/item.htm?id=987", "型号 A", "商品详情"],
  ["https://example.org/news", "喂食器测评", "评测"],
])("按网址和标题区分 %s", (url, title, label) => {
  expect(webSourceLabel({ title, url })).toBe(label);
});

it("部分结果保留核实入口，不把引用展示为商品推荐", () => {
  const source = { title: "型号 A", url: "https://item.jd.com/123.html" };
  render(<QuickReplyContext.Provider value={{ draft: vi.fn(), send: vi.fn(), busy: false }}>
    <WebAnswerLinks links={citedWebLinks(`[来源](<${source.url}>)`, [source])} partial last onOpen={vi.fn()} />
  </QuickReplyContext.Provider>);
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.getByRole("button", { name: "继续核实" })).toBeVisible();
});

it("流式整理时显示本次检索事件的来源数", () => {
  render(<RunProcess streaming agent={{ provider: "test", platform: "local", rounds: 1, status: "done", events: [{
    round: 0, tool_call_id: "summary", tool_name: "agent_run_state", status: "running", message: "正在整理 3 个来源",
    data: { stage: "execute", streaming_answer: true, source_count: 3 },
  }] }} />);
  expect(screen.getByRole("status")).toHaveTextContent("正在整理 3 个来源");
});
