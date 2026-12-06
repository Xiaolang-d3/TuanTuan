import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerClarification, RunProcess } from "./MessagePresentation";
import { ImageGenerationProgress } from "./ImageGenerationProgress";
import type { AgentRunResult } from "./types";

type RunEvent = AgentRunResult["events"][number];

function event(toolCallId: string, message: string, options: Partial<RunEvent> = {}): RunEvent {
  return { round: 1, tool_call_id: toolCallId, tool_name: "agent_thinking", status: "done", message, ...options };
}

function run(options: Partial<AgentRunResult> = {}): AgentRunResult {
  return { provider: "test", platform: "local", rounds: 1, status: "done", events: [], ...options };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ComposerClarification", () => {
  it("submits only a nonblank confirmed reply and resets choices for a different question", () => {
    const onChoose = vi.fn();
    const onCancel = vi.fn();
    const question = { question: "哪一份？", options: [{ id: "a", label: "甲", send: "选择甲" }], allowCustom: true };
    const view = render(<ComposerClarification clarification={question} busy={false} onChoose={onChoose} onCancel={onCancel} />);
    const proceed = screen.getByRole("button", { name: "继续" });
    fireEvent.click(screen.getByRole("radio", { name: "自定义回复" }));
    const input = screen.getByRole("textbox", { name: "填写自定义回复" });
    fireEvent.change(input, { target: { value: "   " } });
    expect(proceed).toBeDisabled();
    fireEvent.change(input, { target: { value: "  选第三份  " } });
    fireEvent.click(proceed);
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("选第三份");
    fireEvent.click(screen.getByRole("button", { name: "结束任务" }));
    expect(onCancel).toHaveBeenCalledOnce();
    view.rerender(<ComposerClarification clarification={{ ...question, question: "换一个问题", allowCustom: false }} busy={false} onChoose={onChoose} onCancel={onCancel} />);
    expect(screen.getByRole("button", { name: "继续" })).toBeDisabled();
    expect(screen.queryByRole("radio", { name: "自定义回复" })).not.toBeInTheDocument();
  });
});

describe("RunProcess", () => {
  it("renders only the actual plan as task rows and does not imply work is running after stop", () => {
    const steps: NonNullable<AgentRunResult["plan"]>["steps"] = [
      { id: "read", title: "读资料", tool_name: "search_library", risk: "read_only", status: "done" },
      { id: "check", title: "核对内容", tool_name: "citation_validator", risk: "read_only", status: "running" },
      { id: "write", title: "整理提纲", tool_name: "agent_tool", risk: "read_only", status: "blocked" }
    ];
    const agent = run({ plan: { goal: "阅读", route: "general", requires_confirmation: false, steps } });
    const view = render(<RunProcess streaming agent={agent} />);
    const tasks = screen.getByRole("region", { name: "任务步骤" });
    expect(tasks).toHaveTextContent("已完成 1/3");
    const rows = within(tasks).getAllByRole("listitem");
    expect(rows[1]).toHaveAttribute("aria-current", "step");
    expect(rows[2]).toHaveTextContent("受阻");
    view.rerender(<RunProcess streaming stopping agent={agent} />);
    expect(rows[1]).not.toHaveAttribute("aria-current");
    expect(rows[1]).toHaveTextContent("未完成");
  });

  it("uses actual web searches and evidence checks to show live progress through a retry", () => {
    const steps: NonNullable<AgentRunResult["plan"]>["steps"] = [
      { id: "search", title: "检索公开资料", tool_name: "search_public_web", risk: "read_only", status: "pending" }
    ];
    const planner = event("plan", "已规划步骤", { tool_name: "agent_planner", data: { plan: { steps } } });
    const search = event("search-1", "正在检索：首轮查询", { tool_name: "search_public_web", status: "running" });
    const check = event("check-1", "正在核对检索证据", { tool_name: "web_evidence_check", status: "running" });
    const retry = { ...search, tool_call_id: "search-2", round: 2, message: "正在检索：补查缺口" };
    const events = [planner, search];
    const view = render(<RunProcess streaming agent={run({ events: [...events] })} />);
    const tasks = screen.getByRole("region", { name: "任务步骤" });
    const step = within(tasks).getByRole("listitem");
    expect(step).toHaveAttribute("aria-current", "step");
    expect(tasks).toHaveTextContent("已完成 0/1");

    events.push({ ...search, status: "done", message: "首轮检索已完成" }, check);
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在核对检索证据");
    expect(tasks).toHaveTextContent("已完成 1/1");

    const gap = "仍有证据缺口，准备补查";
    events.push({ ...check, status: "done", message: gap, data: { decision: "search", gap: "缺少官方发布日期", query: "内部查询建议" } });
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent(gap);

    events.push(retry);
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在检索：补查缺口");
    expect(step).toHaveAttribute("aria-current", "step");
    expect(tasks).toHaveTextContent("已完成 0/1");

    const covered = "证据已覆盖目标，正在整理回答";
    events.push(
      { ...retry, status: "done", message: "补查已完成" },
      { ...check, tool_call_id: "check-2", round: 2, status: "done", message: covered, data: { decision: "answer" } }
    );
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent(covered);
    expect(tasks).toHaveTextContent("已完成 1/1");
    const log = screen.getByRole("region", { name: "执行记录，可滚动查看" });
    expect(within(log).getByText("首轮检索已完成")).toBeVisible();
    fireEvent.click(within(log).getByRole("button", { name: `展开${gap}的执行说明` }));
    expect(within(log).getByText("证据缺口：缺少官方发布日期")).toBeVisible();
    expect(within(log).queryByText("内部查询建议")).not.toBeInTheDocument();
    expect(within(log).getByText("补查已完成")).toBeVisible();
    expect(within(log).getByText(covered)).toBeVisible();
  });

  it("tracks same-tool steps by ID and shows the task evidence decision and partial outcome", () => {
    const steps: NonNullable<AgentRunResult["plan"]>["steps"] = [
      { id: "notice", title: "查发布公告", tool_name: "search_public_web", risk: "read_only", status: "pending" },
      { id: "terms", title: "查生效条款", tool_name: "search_public_web", risk: "read_only", status: "pending",
        expected_result: "找到官方生效日期", depends_on: ["notice"] }
    ];
    const planner = event("plan", "已规划步骤", { tool_name: "agent_planner", data: { plan: { steps } } });
    const search = event("terms-search", "正在执行 search_public_web", { tool_name: "search_public_web", status: "running" });
    const identifiedSearch = { ...search, data: { step_id: "terms" } };
    const events = [planner, search, identifiedSearch];
    const view = render(<RunProcess streaming agent={run({ events: [...events] })} />);
    const tasks = screen.getByRole("region", { name: "任务步骤" });
    const [notice, terms] = within(tasks).getAllByRole("listitem");
    expect(notice).toHaveTextContent("查发布公告待执行");
    expect(notice).not.toHaveAttribute("aria-current");
    expect(terms).toHaveAttribute("aria-current", "step");
    expect(within(terms).getByText("预期结果：找到官方生效日期")).toBeVisible();
    expect(within(terms).getByText("依赖步骤：查发布公告")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("正在进行：查生效条款");

    const check = event("evidence", "正在执行 task_evidence_check", {
      tool_name: "task_evidence_check", status: "running", data: { step_id: "terms" }
    });
    events.push(
      { ...search, status: "done", message: "已读取条款" },
      { ...search, tool_call_id: "previous-plan-search", status: "done", data: { step_id: "old" } },
      check
    );
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在核对任务结果");
    expect(notice).toHaveTextContent("查发布公告待执行");
    expect(tasks).toHaveTextContent("已完成 1/2");

    const gap = "缺少官方生效日期";
    const decision = "证据不足，准备交付部分结果";
    events.push({ ...check, status: "done", message: gap,
      data: { step_id: "notice", decision: "partial", gap, query: "内部查询建议" } });
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent(decision);
    expect(notice).toHaveTextContent("查发布公告待执行");
    expect(tasks).toHaveTextContent("已完成 1/2");
    const log = screen.getByRole("region", { name: "执行记录，可滚动查看" });
    fireEvent.click(within(log).getByRole("button", { name: `展开${decision}的执行说明` }));
    expect(within(log).getByText(`证据缺口：${gap}`)).toBeVisible();
    expect(within(log).queryByText("内部查询建议")).not.toBeInTheDocument();

    const agent = run({ events, status: "failed", stop_reason: "partial_result",
      error: { code: "task_evidence_incomplete", message: gap, retryable: false } });
    view.rerender(<RunProcess streaming={false} agent={agent} content="已取得条款摘要。" />);
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveTextContent("部分结果");
    expect(screen.getByText(gap)).toBeVisible();
    expect(screen.queryByText("生成失败")).not.toBeInTheDocument();
  });

  it("announces a published evidence replan and shows the added step as pending", () => {
    const original = { id: "notice", title: "查发布公告", tool_name: "search_public_web", status: "done" };
    const added = { ...original, id: "terms", title: "查生效条款", status: "pending" };
    const check = event("evidence", "发现证据缺口，已调整后续步骤", {
      tool_name: "task_evidence_check", data: { decision: "replan", step_id: "terms", gap: "缺少生效条款" }
    });
    const planner = event("replan", "已按证据缺口调整计划", {
      tool_name: "agent_planner", data: { evidence_replan: true, plan: { steps: [original, added] } }
    });
    render(<RunProcess streaming agent={run({ events: [check, planner] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("已按证据缺口调整计划");
    const tasks = screen.getByRole("region", { name: "任务步骤" });
    expect(within(tasks).getAllByRole("listitem")[1]).toHaveTextContent("查生效条款待执行");
    expect(tasks).toHaveTextContent("已完成 1/2");
  });

  it("shows a partial evidence result when the run finishes with a verified subset", () => {
    const check = event("check", "证据不足，正在整理可核实的结果", { tool_name: "web_evidence_check", data: { decision: "partial" } });
    const view = render(<RunProcess streaming agent={run({ events: [check] })} />);
    expect(screen.getByRole("status")).toHaveTextContent(check.message);
    const agent = run({
      events: [check], status: "failed", stop_reason: "partial_result",
      error: { code: "web_evidence_incomplete", message: "缺少官方发布日期", retryable: false }
    });
    view.rerender(<RunProcess streaming={false} agent={agent} content="仍待核实：缺少官方发布日期。" />);
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveTextContent("部分结果");
    expect(screen.queryByText("生成失败")).not.toBeInTheDocument();
  });

  it("uses the latest planner carrying steps and preserves the terminal plan", () => {
    const oldStep = { id: "old", title: "原计划", tool_name: "search_public_web", risk: "read_only", status: "pending" } as const;
    const replacement = { ...oldStep, id: "new", title: "替代计划" };
    const planner = event("plan", "已规划步骤", { tool_name: "agent_planner", data: { plan: { steps: [oldStep] } } });
    const replan = { ...planner, round: 2, tool_call_id: "replan", data: { plan: { steps: [replacement] } } };
    const events = [
      planner,
      event("search", "原检索完成", { tool_name: "search_public_web" }),
      replan,
      event("later", "重规划未通过", { tool_name: "agent_planner", status: "failed" })
    ];
    const view = render(<RunProcess streaming agent={run({ events })} />);
    const live = screen.getByRole("region", { name: "任务步骤" });
    expect(within(live).getByRole("listitem")).toHaveTextContent("替代计划待执行");
    expect(live).toHaveTextContent("已完成 0/1");
    expect(within(live).queryByText("原计划")).not.toBeInTheDocument();

    const plan = { goal: "查证", route: "web", requires_confirmation: false, steps: [{ ...replacement, status: "blocked" as const }] };
    const lateSearch = event("retry", "补查已完成", { tool_name: "search_public_web" });
    view.rerender(<RunProcess streaming={false} agent={run({ events: [...events, lateSearch], plan })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const terminal = screen.getByRole("region", { name: "任务步骤" });
    expect(within(terminal).getByRole("listitem")).toHaveTextContent("替代计划受阻");
    expect(terminal).toHaveTextContent("已完成 0/1");
  });

  it("animates a decorative status and updates only a real elapsed time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-24T09:00:00Z"));
    const view = render(<RunProcess streaming agent={run({ started_at: "2026-11-24T09:00:00Z" })} />);
    expect(view.container.querySelector(".run-loading-indicator")).toHaveAttribute("aria-hidden", "true");
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByText("已用时 2s")).toBeVisible();
    expect(screen.getByRole("status")).not.toHaveTextContent("已用时");
    view.rerender(<RunProcess streaming={false} />);
    expect(view.container).toBeEmptyDOMElement();
  });
  it("shows live internal phases immediately without adding empty execution nodes", () => {
    const classify = event("model-stage-classify", "正在理解你的请求", { tool_name: "agent_run_state", status: "running", data: { stage: "classify" } });
    const view = render(<RunProcess streaming agent={run({ events: [classify] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("分析任务 · 正在理解你的请求");
    expect(screen.getByRole("region", { name: "分析任务" })).toBeVisible();
    const plan = event("model-stage-plan", "正在规划步骤", { tool_name: "agent_run_state", status: "running", data: { stage: "plan" } });
    view.rerender(<RunProcess streaming agent={run({ events: [classify, { ...classify, status: "done" }, plan] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("规划步骤 · 正在规划步骤");
    expect(screen.getByRole("region", { name: "规划步骤" })).toBeVisible();
    const past = [{ ...classify, status: "done" as const, message: "已理解请求" }, { ...plan, status: "done" as const, message: "已完成规划" }];
    view.rerender(<RunProcess streaming agent={run({ events: past })} />);
    expect(screen.getByRole("status")).toHaveClass("sr-only");
    expect(screen.getByRole("button", { name: "收起思考与执行过程" })).toHaveTextContent("思考与执行过程");
    expect(screen.queryByText("尚未收到当前步骤进度")).not.toBeInTheDocument();
    const call = event("model-stage-execute", "正在等待模型响应", { tool_name: "agent_run_state", status: "running", data: { stage: "execute" } });
    view.rerender(<RunProcess streaming agent={run({ events: [...past, call] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("执行任务 · 正在等待模型响应");
    view.rerender(<RunProcess streaming agent={run({ events: [...past, call] })} content="这是回答" />);
    expect(screen.getByRole("status")).toHaveTextContent("执行任务 · 正在生成回复");
  });

  it("shows only the loading indicator before the first progress event", () => {
    render(<RunProcess streaming />);
    const process = screen.getByRole("region", { name: "思考与执行过程" });
    expect(within(process).queryByRole("button")).not.toBeInTheDocument();
    expect(process.querySelector(".run-loading-indicator")).toBeInTheDocument();
    expect(within(process).getByRole("status")).toHaveClass("sr-only");
    expect(within(process).getByRole("status")).toHaveTextContent("请求进行中");
    expect(process).not.toHaveTextContent("尚未收到当前步骤进度");
    expect(screen.queryByText("等待模型响应…")).not.toBeInTheDocument();
    expect(process).not.toHaveTextContent("已用时");
  });

  it("keeps the execution record between steps and shows draft review with visible output", () => {
    const read = event("read", "正在读取知识库", { tool_name: "get_library_context", status: "running" });
    const view = render(<RunProcess streaming agent={run({ events: [read] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在读取知识库");
    const agent = run({ events: [read, { ...read, status: "done", message: "已读取知识库" }] });
    view.rerender(<RunProcess streaming agent={agent} />);
    expect(screen.getByRole("status")).toHaveClass("sr-only");
    expect(screen.getByRole("button", { name: "收起思考与执行过程" })).toHaveTextContent("思考与执行过程");
    expect(screen.queryByText("尚未收到当前步骤进度")).not.toBeInTheDocument();
    expect(screen.getByText("已读取知识库")).toBeVisible();
    view.rerender(<RunProcess streaming agent={agent} content="这是回答" />);
    expect(screen.getByRole("status")).not.toHaveTextContent("正在生成回复");
    const review = event("draft-review", "正在核对草稿", { tool_name: "delivery_validator", status: "running" });
    view.rerender(<RunProcess streaming agent={run({ events: [...agent.events, review] })} content="这是回答" />);
    expect(screen.getByRole("status")).toHaveTextContent("核对与交付 · 正在核对草稿");
    expect(within(screen.getByRole("region", { name: "核对与交付" })).getByText("正在核对草稿")).toBeVisible();
  });

  it("shows the current activity in the header and its expandable record", () => {
    const agent = run({ events: [event("search", "正在检索公开资料", { tool_name: "search_public_web", status: "running" })] });
    render(<RunProcess streaming agent={agent} />);
    expect(screen.getByRole("status")).toHaveTextContent("执行任务 · 正在检索公开资料");
    expect(within(screen.getByRole("region", { name: "执行任务" })).getByText("正在检索公开资料")).toBeVisible();
  });

  it("shows the specific tool task in the current execution header", () => {
    const agent = run({ events: [event("search", "正在检索：Python 异步任务", { tool_name: "search_public_web", status: "running" })] });
    render(<RunProcess streaming agent={agent} />);
    expect(within(screen.getByRole("region", { name: "执行任务" })).getByText("正在检索：Python 异步任务")).toBeVisible();
    expect(screen.getByRole("button", { name: "收起思考与执行过程" })).toHaveTextContent("Python 异步任务");
  });

  it("shows only the accessible waterfall animation during image generation", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-17T12:00:08Z"));
    const image = event("image", "正在生成图片", { tool_name: "image_generation", status: "running" });
    const view = render(<><RunProcess streaming agent={run({ started_at: "2026-10-17T12:00:00Z", events: [image] })} /><ImageGenerationProgress /></>);
    expect(screen.getByRole("status", { name: "正在生成图片" })).toHaveTextContent("");
    expect(view.container.querySelector(".image-generation-waterfall")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText("正在生成图片")).not.toBeInTheDocument();
    expect(screen.queryByText("已用时 8s")).not.toBeInTheDocument();
    expect(view.container.querySelector(".spinning")).toBeNull();
    expect(screen.queryByRole("button", { name: /思考与执行过程/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "执行记录，可滚动查看" })).not.toBeInTheDocument();
  });

  it("updates image progress in place and keeps the completed operation inspectable", () => {
    const image = event("image", "正在生成图片", { tool_name: "image_generation", status: "running" });
    const view = render(<RunProcess streaming agent={run({ events: [image] })} />);
    view.rerender(<RunProcess streaming agent={run({ events: [image, { ...image, message: "正在保存图片" }] })} />);
    expect(screen.queryByText("正在生成图片")).not.toBeInTheDocument();
    expect(screen.queryByText("正在保存图片")).not.toBeInTheDocument();
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<RunProcess streaming={false} agent={run({ duration_ms: 8200, events: [{ ...image, status: "done", message: "已生成 1 张图片" }] })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("已生成 1 张图片")).toBeVisible();
    expect(view.container.querySelector(".image-generation-progress")).toBeNull();
    expect(screen.queryByRole("button", { name: "展开已生成 1 张图片的执行说明" })).not.toBeInTheDocument();
    expect(screen.queryByText("未记录")).not.toBeInTheDocument();
  });

  it("shows visual review after the image generation stage finishes", () => {
    const image = event("image", "成品已就绪", { tool_name: "image_generation", status: "done" });
    const review = event("review", "正在检查主体、构图和画面文字", { tool_name: "image_review", status: "running" });
    render(<RunProcess streaming agent={run({ events: [image, review] })} />);
    expect(screen.getByRole("button", { name: "收起思考与执行过程" })).toHaveTextContent(review.message);
    expect(screen.queryByRole("status", { name: "正在生成图片" })).not.toBeInTheDocument();
  });

  it("keeps earlier reasoning and image failures while removing only the live duplicate", () => {
    const thought = event("thought", "按用户描述安排构图。");
    const image = event("image", "正在生成图片", { tool_name: "image_generation", status: "running" });
    const view = render(<RunProcess streaming agent={run({ events: [thought, image] })} />);
    expect(screen.queryByText(thought.message)).not.toBeInTheDocument();
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<RunProcess streaming={false} agent={run({ status: "failed", events: [thought, { ...image, status: "failed", message: "生图服务超时" }] })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    fireEvent.click(screen.getByRole("button", { name: "展开生图服务超时的执行说明" }));
    expect(screen.getByText("原因：生图服务超时")).toBeVisible();
  });

  it("removes image animation as soon as stopping is requested and keeps the cancelled outcome", () => {
    const image = event("image", "正在生成图片", { tool_name: "image_generation", status: "running" });
    const agent = run({ events: [image] });
    const view = render(<RunProcess streaming agent={agent} />);
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<RunProcess streaming stopping agent={agent} />);
    expect(view.container.querySelector(".image-generation-waterfall")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("正在停止生成");
    view.rerender(<RunProcess streaming={false} agent={{ ...agent, status: "cancelled", duration_ms: 3000 }} />);
    expect(screen.getByText("已停止")).toBeVisible();
    expect(view.container.querySelector(".image-generation-waterfall")).toBeNull();
  });

  it("shows action nodes without exposing raw provider reasoning or routing text", () => {
    const raw = `Internal reasoning. ${"Private deliberation. ".repeat(40)}`;
    const view = render(<RunProcess streaming agent={run({ events: [
      event("route", "已识别为资料研究，需要先规划并限制可用工具"),
      event("thought-1", raw, { data: { source: "model_reasoning" } }),
      event("read", "已读取项目资料", { tool_name: "get_library_context" }),
      event("thought-2", "Now decide what to answer.")
    ] })} />);
    expect(screen.getByText("已读取项目资料")).toBeVisible();
    expect(view.container.querySelector(".run-process-thought")).toBeNull();
    expect(view.container.textContent).not.toMatch(/Internal reasoning|Private deliberation|Now decide|已识别为/);
  });

  it("uses only a thinking status when no action has started", () => {
    render(<RunProcess streaming agent={run({ events: [event("thought", "Unfiltered deliberation", { status: "running" })] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在思考");
    expect(screen.queryByText("Unfiltered deliberation")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /思考与执行过程/ })).not.toBeInTheDocument();
  });

  it("updates a repeated call in its original position and preserves distinct calls with the same text", () => {
    const agent = run({ events: [
      event("search-1", "正在搜索资料", { tool_name: "search_public_web", status: "running" }),
      event("thought", "现在核对来源的可信度。"),
      event("search-1", "已读取公开资料", { tool_name: "search_public_web", status: "done" }),
      event("read-1", "已读取项目资料", { tool_name: "get_library_context" }),
      event("read-2", "已读取项目资料", { tool_name: "get_library_context" })
    ] });
    render(<RunProcess agent={agent} streaming={false} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const completed = screen.getByText("已读取公开资料");
    const firstRead = screen.getAllByText("已读取项目资料")[0];
    expect(screen.queryByText("正在搜索资料")).not.toBeInTheDocument();
    expect(completed.compareDocumentPosition(firstRead) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("现在核对来源的可信度。")).not.toBeInTheDocument();
    expect(screen.getAllByText("已读取项目资料")).toHaveLength(2);
  });

  it("summarizes only distinct visible execution records and keeps their details expandable", () => {
    const search = event("search", "正在搜索资料", { tool_name: "search_public_web", status: "running" });
    render(<RunProcess streaming={false} agent={run({ duration_ms: 3200, events: [
      search,
      event("internal", "隐藏的内部阶段", { tool_name: "agent_run_state" }),
      { ...search, status: "failed", message: "搜索超时" },
      event("read", "已读取知识库", { tool_name: "get_library_context" }),
      event("write", "写入被阻止", { tool_name: "agent_tool", status: "blocked" })
    ] })} />);
    const toggle = screen.getByRole("button", { name: "展开思考与执行过程" });
    expect(toggle).toHaveTextContent("用时 3.2s");
    expect(toggle).toHaveAccessibleDescription("3 条执行记录 · 1 条失败 · 1 条受阻");
    expect(screen.queryByRole("region", { name: "执行记录，可滚动查看" })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    const log = screen.getByRole("region", { name: "执行记录，可滚动查看" });
    expect(within(log).getByText("已读取知识库")).toBeVisible();
    fireEvent.click(within(log).getByRole("button", { name: "展开搜索超时的执行说明" }));
    expect(within(log).getByText("原因：搜索超时")).toBeVisible();
  });

  it("keeps the user's collapsed choice while live events update", () => {
    const agent = run({ events: [event("read", "已读取资料", { tool_name: "get_library_context" })] });
    const view = render(<RunProcess agent={agent} streaming />);
    fireEvent.click(screen.getByRole("button", { name: "收起思考与执行过程" }));
    view.rerender(<RunProcess agent={{ ...agent, events: [event("read", "已读取两份资料", { tool_name: "get_library_context" })] }} streaming />);
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("已读取两份资料")).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("已读取两份资料")).toBeVisible();
  });

  it("collapses when the run ends, freezes its duration and keeps its process available", () => {
    const agent = run({ events: [event("read", "已读取资料", { tool_name: "get_library_context" })] });
    const view = render(<RunProcess agent={agent} streaming />);
    view.rerender(<RunProcess agent={{ ...agent, duration_ms: 389_000 }} streaming={false} />);
    const process = screen.getByRole("region", { name: "思考与执行过程" });
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveTextContent("用时 389s");
    expect(screen.getByText("已读取资料")).not.toBeVisible();
    expect(process.querySelector(".spinning")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("已读取资料")).toBeVisible();
  });

  it.each([
    ["failed", "生成失败"],
    ["cancelled", "已停止"],
    ["waiting_user", "等待确认"]
  ] as const)("shows %s as a single terminal outcome without a spinner", (status, label) => {
    const agent = run({ status, duration_ms: 8_000, events: [event("search", "正在检索资料", { tool_name: "search_library", status: "running" })] });
    const view = render(<RunProcess agent={agent} streaming={false} />);
    const toggle = screen.getByRole("button", { name: "展开思考与执行过程" });
    expect(toggle).toHaveTextContent("用时 8s");
    expect(within(toggle).getAllByText(label)).toHaveLength(1);
    expect(view.container.querySelector(".spinning")).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByText("检索资料")).toBeVisible();
  });

  it("does not report a completed answer as failed because one tool failed", () => {
    const agent = run({ duration_ms: 12_000, events: [event("search", "本次检索没有结果，已改用已有资料。", { tool_name: "search_library", status: "failed" })] });
    render(<RunProcess agent={agent} streaming={false} />);
    expect(screen.queryByText("生成失败")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("本次检索没有结果，已改用已有资料。")).toBeVisible();
    expect(screen.queryByText("生成失败")).not.toBeInTheDocument();
  });

  it("does not invent elapsed time for historical messages without run timing", () => {
    const agent = run({ events: [event("read", "已读取资料", { tool_name: "get_library_context" })] });
    render(<RunProcess agent={agent} streaming={false} />);
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveTextContent("思考与执行过程");
    expect(screen.queryByText(/用时/)).not.toBeInTheDocument();
  });

  it("uses persisted duration for a historical run rather than time since opening it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-11T03:00:00Z"));
    render(<RunProcess agent={run({ duration_ms: 61_500 })} streaming={false} />);
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveTextContent("用时 61.5s");
    act(() => vi.advanceTimersByTime(120_000));
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveTextContent("用时 61.5s");
  });

  it("uses the run's start time without resetting elapsed time when the activity changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-11T03:00:11Z"));
    const agent = run({ started_at: "2026-10-11T03:00:00Z", events: [event("search", "正在查阅公开资料", { tool_name: "search_public_web", status: "running" })] });
    const view = render(<RunProcess agent={agent} streaming />);
    expect(screen.getByText("已用时 11s")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(4_000));
    const execute = event("execute", "正在等待模型响应", { tool_name: "agent_run_state", status: "running", data: { stage: "execute" } });
    view.rerender(<RunProcess agent={{ ...agent, events: [event("search", "已完成查阅", { tool_name: "search_public_web" }), execute] }} streaming content="回答正在生成" />);
    expect(screen.getByRole("status")).toHaveTextContent("执行任务 · 正在生成回复");
    expect(screen.getByText("已用时 15s")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(2_000));
    expect(screen.getByText("已用时 17s")).toBeInTheDocument();
  });

  it("shows the stop request in the same process header", () => {
    const view = render(<RunProcess streaming stopping />);
    const process = screen.getByRole("region", { name: "思考与执行过程" });
    expect(within(process).getByRole("status")).toHaveTextContent("正在停止生成");
    expect(screen.getAllByText("正在停止生成")).toHaveLength(1);
    view.rerender(<RunProcess agent={run({ status: "cancelled", duration_ms: 3_000 })} streaming={false} />);
    expect(process.querySelector(".spinning")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveTextContent("已停止");
  });
});


describe("execution record interaction", () => {
  it("collapses the previous node when another one is selected", () => {
    render(<RunProcess streaming agent={run({ events: [
      event("a", "已检索甲", { tool_name: "search_public_web", data: { query: "甲", sources: [] } }),
      event("b", "已检索乙", { tool_name: "search_public_web", data: { query: "乙", sources: [] } })
    ] })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开已检索甲的执行说明" }));
    expect(screen.getByText("检索：甲")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "展开已检索乙的执行说明" }));
    expect(screen.queryByText("检索：甲")).not.toBeInTheDocument();
    expect(screen.getByText("检索：乙")).toBeVisible();
  });

  it("merges historical citation repair rounds into one node and identifies the failing stage", () => {
    const reason = "来源引用修正未返回有效补丁，已保留原始草稿";
    render(<RunProcess streaming={false} content="保留的草稿" agent={run({ status: "failed", duration_ms: 182200,
      error: { code: "citation_validation_failed", message: reason, retryable: false }, events: [
        event("citation-2", "回答没有使用 Markdown 链接引用本轮搜索来源，正在自动修正", { tool_name: "citation_validator", status: "running" }),
        event("citation-3", reason, { tool_name: "citation_validator", status: "failed", data: { original_draft_preserved: true } })
      ] })} />);
    expect(screen.queryByText("生成失败")).not.toBeInTheDocument();
    expect(screen.getByText("引用校验未通过")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getAllByText("核对引用未通过")).toHaveLength(1);
    expect(screen.queryByText(/检查：/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开核对引用未通过的执行说明" }));
    expect(screen.getByText("检查：回答未附本轮来源链接")).toBeVisible();
    expect(screen.getByText(`原因：${reason}`)).toBeVisible();
    expect(screen.getByText("处理：原始草稿已保留，来源引用尚未核验。")).toBeVisible();
  });

  it("does not repeat the draft warning already present in the answer", () => {
    render(<RunProcess streaming={false} content="草稿\n\n> 来源引用校验未完成，已保留原始草稿。" agent={run({ status: "failed",
      error: { code: "citation_validation_failed", message: "引用修正失败", retryable: false } })} />);
    expect(screen.getByText("引用校验未通过")).toBeVisible();
    expect(screen.queryByText(/展开执行节点可查看原因/)).not.toBeInTheDocument();
  });

  it("never renders a paused-follow hint or jump button in the execution record", () => {
    const view = render(<RunProcess streaming agent={run({ events: [event("read", "已读取资料", { tool_name: "get_library_context", data: { sources: [] } })] })} />);
    expect(screen.getByRole("region", { name: "执行记录，可滚动查看" })).toBeVisible();
    expect(view.container.querySelector(".run-process-followbar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "收起思考与执行过程" }));
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(view.container.querySelector(".run-process-followbar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开已读取资料的执行说明" }));
    expect(view.container.querySelector(".run-process-followbar")).toBeNull();
    expect(screen.queryByText("已暂停跟随")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /回到最新/ })).not.toBeInTheDocument();
  });

  it("preserves reading position and resumes following after scrolling back to the latest", () => {
    const a = event("a", "已读取资料", { tool_name: "get_library_context", data: { sources: [] } });
    const view = render(<RunProcess streaming agent={run({ events: [a] })} />);
    const records = screen.getByRole("region", { name: "执行记录，可滚动查看" });
    let height = 600;
    Object.defineProperties(records, { scrollHeight: { get: () => height }, clientHeight: { value: 200 } });
    const b = event("b", "正在检索 A", { tool_name: "search_public_web", status: "running", data: { arguments: { query: "A" } } });
    view.rerender(<RunProcess streaming agent={run({ events: [a, b] })} />);
    expect(records.scrollTop).toBe(600);
    records.scrollTop = 90;
    fireEvent.scroll(records);
    const c = event("c", "已核对引用", { tool_name: "citation_validator" });
    height = 800;
    view.rerender(<RunProcess streaming agent={run({ events: [a, b, c] })} />);
    expect(records.scrollTop).toBe(90);
    view.rerender(<RunProcess streaming agent={run({ events: [a, { ...b, status: "done" }, c] })} />);
    expect(records.scrollTop).toBe(90);
    records.scrollTop = 800;
    fireEvent.scroll(records);
    fireEvent.click(screen.getByRole("button", { name: "展开已读取资料的执行说明" }));
    height = 900;
    const d = event("d", "正在生成回答", { tool_name: "model_provider", status: "running" });
    view.rerender(<RunProcess streaming agent={run({ events: [a, b, c, d] })} />);
    expect(records.scrollTop).toBe(800);
    expect(screen.getByRole("button", { name: "收起已读取资料的执行说明" })).toHaveAttribute("aria-expanded", "true");
    records.scrollTop = 700;
    fireEvent.scroll(records);
    expect(view.container.querySelector(".run-process-followbar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "收起思考与执行过程" }));
    view.rerender(<RunProcess streaming agent={run({ events: [a, b, c, { ...d, message: "正在生成最终回答" }] })} />);
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveTextContent("正在生成最终回答");
    expect(records).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(records.scrollTop).toBe(900);
  });

  it("opens only the selected call and updates its result without exposing raw payloads", () => {
    const a = event("a", "正在检索甲", { tool_name: "search_public_web", status: "running", data: { arguments: { query: "甲", api_key: "secret-key" }, debug: "private-debug" } });
    const b = event("b", "已检索乙", { tool_name: "search_public_web", data: { query: "乙", sources: [{ title: "乙来源", url: "https://example.com/b", content: "private-body" }] } });
    const view = render(<RunProcess streaming agent={run({ events: [a, b] })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开正在检索甲的执行说明" }));
    expect(screen.getByText("检索：甲")).toBeVisible();
    expect(screen.queryByText("正在等待返回结果。")).not.toBeInTheDocument();
    expect(screen.queryByText("检索：乙")).not.toBeInTheDocument();
    const done = { ...a, status: "done", message: "已检索甲", data: { sources: [{ title: "甲来源", url: "https://example.com/a" }] } };
    view.rerender(<RunProcess streaming agent={run({ events: [a, done, b] })} />);
    expect(screen.getByRole("button", { name: "收起已检索甲的执行说明" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("检索：甲")).toBeVisible();
    expect(screen.getByText("找到 1 条公开来源：甲来源")).toBeVisible();
    expect(view.container.textContent).not.toMatch(/secret-key|private-debug|private-body|https:\/\/example|api_key/);
    expect(screen.queryByText("详情")).not.toBeInTheDocument();
  });

  it("ticks from the real node start, freezes recorded seconds and removes the loading indicator at completion", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-15T00:00:00.800Z"));
    const a = event("a", "正在读取资料", { tool_name: "get_library_context", status: "running", started_at: "2026-10-15T00:00:00Z" });
    const view = render(<RunProcess streaming agent={run({ events: [a] })} />);
    expect(screen.getByText("已用 0.8s")).toBeVisible();
    expect(view.container.querySelectorAll(".run-loading-indicator")).toHaveLength(1);
    expect(view.container.querySelectorAll(".is-current-execution")).toHaveLength(1);
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByText("已用 2.8s")).toBeVisible();
    view.rerender(<RunProcess streaming={false} agent={run({ duration_ms: 2800, events: [{ ...a, status: "done", message: "已读取资料", duration_ms: 2800 }] })} />);
    expect(view.container.querySelector(".is-current-execution")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("2.8s")).toBeVisible();
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText("2.8s")).toBeVisible();
  });

  it("keeps failed tools inspectable when the answer already contains their error", () => {
    const error = "检索服务连接超时";
    render(<RunProcess streaming={false} content={error} agent={run({ status: "failed", error: { code: "timeout", message: error, retryable: true }, events: [event("a", error, { tool_name: "search_public_web", status: "failed", duration_ms: 4200 })] })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("4.2s")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "展开检索公开资料失败的执行说明" }));
    expect(screen.getByText(`原因：${error}`)).toBeVisible();
  });

  it("shows the selected call's failure reason and missing history without borrowing the run error", () => {
    const a = event("a", "搜索连接超时", { tool_name: "search_public_web", status: "failed" });
    const b = event("b", "已读取资料", { tool_name: "get_library_context" });
    render(<RunProcess streaming agent={run({ error: { code: "other", message: "另一处错误", retryable: false }, events: [a, b] })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开搜索连接超时的执行说明" }));
    expect(screen.getByText("原因：搜索连接超时")).toBeVisible();
    expect(screen.queryByRole("button", { name: "展开已读取资料的执行说明" })).not.toBeInTheDocument();
    expect(screen.getByText("已读取资料")).toBeVisible();
    expect(screen.queryByText("这次调用未保留更多说明。")).not.toBeInTheDocument();
    expect(screen.queryByText("未记录")).not.toBeInTheDocument();
    expect(screen.queryByText("另一处错误")).not.toBeInTheDocument();
  });
});
