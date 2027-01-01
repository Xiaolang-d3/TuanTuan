import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerClarification, RunDiagnosticsContext, RunProcess } from "./MessagePresentation";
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
  it("requires a new choice when the same search is presented with a new confirmation", () => {
    const onChoose = vi.fn();
    const label = "允许发送这条查询";
    const card = (send: string, busy = false) => <ComposerClarification
      clarification={{ question: "是否发送“公开关键词”？", options: [{ id: "opt_1", label, send }], allowCustom: true }}
      busy={busy} onChoose={onChoose} onCancel={vi.fn()} />;
    const current = `${label}（确认单 002）`;
    const view = render(card(`${label}（确认单 001）`));
    fireEvent.click(screen.getByRole("radio", { name: label }));
    view.rerender(card(current));
    const proceed = screen.getByRole("button", { name: "继续" });
    expect(proceed).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: label }));
    fireEvent.click(proceed);
    view.rerender(card(current, true));
    fireEvent.click(proceed);
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(current);
    view.unmount();
    render(card(current));
    expect(screen.getByRole("button", { name: "继续" })).toBeDisabled();
  });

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
  it("gives plain answers the waiting line while keeping real records and errors", () => {
    const view = render(<RunProcess streaming content="你好" />);
    expect(screen.getByRole("status")).toHaveTextContent("正在回答");
    expect(screen.getByRole("region")).toHaveClass("sr-only");
    view.rerender(<RunProcess streaming={false} content="你好" agent={run({ duration_ms: 2500 })} />);
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<RunProcess streaming={false} content="你好" agent={run({ status: "failed" })} />);
    expect(screen.getByRole("status")).toHaveTextContent("生成失败");
    view.rerender(<RunProcess streaming={false} content="你好" agent={run({ events: [event("r", "已读取资料", { tool_name: "get_library_context" })] })} />);
    expect(screen.getByRole("button")).toBeVisible();
  });

  it("stops the clock in background tabs and catches up on return", () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get");
    try {
      render(<RunProcess streaming />);
      hidden.mockReturnValue(true);
      fireEvent(document, new Event("visibilitychange"));
      act(() => vi.advanceTimersByTime(35_000));
      expect(screen.queryByTitle("本次查看已等待时间")).toBeNull();
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      expect(screen.getByTitle("本次查看已等待时间")).toHaveTextContent("等待更新 · 35 秒");
    } finally {
      hidden.mockRestore();
    }
  });
  it("coalesces bursts of activity but shows a stop immediately", () => {
    vi.useFakeTimers();
    const live = (message: string, stopping = false) => <RunProcess streaming stopping={stopping} agent={run({
      events: [event("read", message, { tool_name: "search_library", status: "running" })]
    })} />;
    const view = render(live("查阅目录"));
    view.rerender(live("查阅前言"));
    act(() => vi.advanceTimersByTime(200));
    view.rerender(live("查阅正文"));
    expect(screen.getByRole("status")).toHaveTextContent("查阅目录");
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByRole("status")).toHaveTextContent("查阅正文");
    view.rerender(live("查阅附录", true));
    expect(screen.getByRole("status")).toHaveTextContent("正在停止");
  });

  it("keeps a step result concise without losing the original record", () => {
    const step = { id: "a", title: "查阅公告", tool_name: "search_public_web", status: "done", risk: "read_only" } as const;
    const search = event("search", "已查阅公告", { tool_name: step.tool_name, data: { step_id: step.id, source_count: 2 } });
    render(<RunProcess streaming={false} agent={run({ events: [search], plan: { goal: "公告", route: "web", requires_confirmation: false, steps: [step] } })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.queryByText(/已查阅公告/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "搜索 1 次 · 2 个来源" }));
    expect(screen.getByText(/已查阅公告/)).toBeVisible();
  });

  it("keeps exceptions visible and reveals earlier successful entries on demand", () => {
    const events = Array.from({ length: 9 }, (_, index) => event(`call-${index}`, `记录 ${index}`, {
      tool_name: "delivery_validator", status: index === 1 ? "failed" : index === 2 ? "waiting_approval" : "done"
    }));
    render(<RunProcess streaming={false} agent={run({ events })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.queryByText("记录 0")).toBeNull();
    for (const index of [1, 2, 6, 7, 8]) expect(screen.getByText(`记录 ${index}`)).toBeVisible();
    const more = screen.getByRole("button", { name: "查看之前的 4 条记录" });
    fireEvent.click(more);
    expect(screen.getByText("记录 0")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "收起早期记录" }));
    expect(screen.queryByText("记录 0")).toBeNull();
  });

  it("groups only consecutive successful searches and keeps unique previews and failed calls separate", () => {
    const source = { title: "公告原文", url: "https://example.org/news", evidence_excerpt: "明日起施行" };
    const search = event("a", "已搜索", { tool_name: "search_public_web", data: { query: "日期", sources: [source] } });
    const events = [{ ...search, status: "running" }, search,
      { ...search, tool_call_id: "b", data: { ...search.data, query: "公告" } },
      event("c", "搜索超时", { tool_name: "search_public_web", status: "failed" }),
      { ...search, tool_call_id: "d", message: "补查结束" }];
    render(<RunProcess streaming={false} agent={run({ events })} />);
    expect(screen.getByRole("status")).toHaveTextContent("3 次搜索 · 1 个来源");
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("搜索超时")).toBeVisible();
    expect(screen.getByText(/补查结束/)).toBeVisible();
    expect(screen.queryByText(/已搜索 · 日期/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "搜索公开资料 · 2 次" }));
    expect(screen.getByText(/已搜索 · 日期/)).toBeVisible();
    expect(screen.getByText(/已搜索 · 公告/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "预览 1 个来源" }));
    expect(screen.getByText("明日起施行")).toBeVisible();
  });

  it("signals a quiet period and clears it on progress without resetting total time", () => {
    vi.useFakeTimers();
    const view = render(<RunProcess streaming />);
    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.getByText(/等待更新/)).toBeVisible();
    view.rerender(<RunProcess streaming agent={run({ events: [event("a", "正在查资料", { tool_name: "search_library", status: "running" })] })} />);
    expect(screen.queryByText(/等待更新/)).toBeNull();
    expect(screen.getByTitle("本次查看已等待时间")).toHaveTextContent("30 秒");
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByTitle("本次查看已等待时间")).toHaveTextContent("1 分钟未更新 · 1 分 30 秒");
    view.rerender(<RunProcess streaming content="回答" />);
    expect(screen.getByRole("status")).toHaveTextContent("正在回答");
    expect(screen.queryByText(/未更新/)).toBeNull();
    view.rerender(<RunProcess streaming={false} agent={run({ status: "failed", error: { code: "timeout", message: "请求超时", retryable: true } })} />);
    expect(screen.getByRole("status")).toHaveTextContent("生成失败 · 可重试");
  });

  it("renders only the actual plan as task rows and does not imply work is running after stop", () => {
    const steps: NonNullable<AgentRunResult["plan"]>["steps"] = [
      { id: "read", title: "读资料", tool_name: "search_library", risk: "read_only", status: "done" },
      { id: "check", title: "核对内容", tool_name: "citation_validator", risk: "read_only", status: "running" },
      { id: "write", title: "整理提纲", tool_name: "agent_tool", risk: "read_only", status: "blocked" }
    ];
    const agent = run({ plan: { goal: "阅读", route: "general", requires_confirmation: false, steps } });
    const view = render(<RunProcess streaming agent={agent} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const tasks = screen.getByRole("list", { name: "任务步骤" });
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
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const tasks = screen.getByRole("list", { name: "任务步骤" });
    const step = within(tasks).getByRole("listitem");
    expect(step).toHaveAttribute("aria-current", "step");

    events.push({ ...search, status: "done", message: "首轮检索已完成" }, check);
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("检索公开资料");

    const gap = "仍有证据缺口，准备补查";
    events.push({ ...check, status: "done", message: gap, data: { decision: "search", gap: "缺少官方发布日期", query: "内部查询建议" } });
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("检索公开资料");

    events.push(retry);
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("检索公开资料");
    expect(step).toHaveAttribute("aria-current", "step");

    const covered = "证据已覆盖目标，正在整理回答";
    events.push(
      { ...retry, status: "done", message: "补查已完成" },
      { ...check, tool_call_id: "check-2", round: 2, status: "done", message: covered, data: { decision: "answer" } }
    );
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("检索公开资料");
    const log = screen.getByRole("list", { name: "任务过程" });
    expect(within(log).getByText("首轮检索已完成")).toBeVisible();
    expect(within(log).queryByText("内部查询建议")).not.toBeInTheDocument();
    expect(within(log).getByText("补查已完成")).toBeVisible();
    expect(within(log).getByText(covered)).toBeVisible();
  });

  it("keeps parallel search titles, queries and progress matched when the second call finishes first", () => {
    const steps = ["查赛程", "查参与方式"].map(title => ({ id: title, title, tool_name: "search_public_web", status: "pending" }));
    const planner = event("plan", "已规划步骤", { tool_name: "agent_planner", data: { plan: { steps } } });
    const searches = steps.map((step, index) => event(step.id, "正在检索", {
      tool_name: step.tool_name, status: "running", data: { step_id: step.id, query: ["上海站时间", "上海站报名"][index] }
    }));
    const events = [planner, ...searches];
    const view = render(<RunProcess streaming agent={run({ events })} />);
    expect(screen.getByRole("status")).toHaveTextContent("同时检索 2 项资料");
    expect(screen.getByRole("status")).toHaveTextContent("查参与方式 · 上海站报名");
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const rows = Array.from(screen.getByRole("list", { name: "任务步骤" }).children);
    expect(rows[0]).toHaveTextContent("进行中");
    expect(rows[1]).toHaveTextContent("进行中");
    expect(rows.filter(row => row.hasAttribute("aria-current"))).toEqual([rows[1]]);
    view.rerender(<RunProcess streaming agent={run({ events: [...events, { ...searches[1], status: "done" }] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("查赛程 · 上海站时间");
    expect(rows[0]).toHaveAttribute("aria-current", "step");
    expect(rows[1]).toHaveTextContent("已完成");
    expect(screen.queryByText(/已核实/)).not.toBeInTheDocument();
  });

  it("separates finished searches from verified goals across a replan, another check and replay", () => {
    const first = { id: "schedule", title: "查赛程", tool_name: "search_public_web", status: "done", risk: "read_only" } as const;
    const added = { ...first, id: "join", title: "补查报名公告", status: "pending" } as const;
    const plan = { goal: "时间和参与方式", route: "web_research", requires_confirmation: false, steps: [first, added] };
    const planner = event("replan", "已调整计划", { tool_name: "agent_planner", data: { evidence_replan: true, plan } });
    const check = event("check", "仍有证据缺口", { tool_name: "web_evidence_check", data: {
      decision: "replan", step_id: added.id, criteria_count: 2, supported_count: 1, missing_criteria: ["参与方式"],
      support: { 时间: ["W1", "W2"] }, next_call: { query: "内部建议" }
    } });
    const events = [planner, check];
    const view = render(<RunProcess streaming agent={run({ events })} />);
    expect(screen.getByRole("status")).toHaveTextContent("补查报名公告");
    expect(screen.getByRole("status")).toHaveTextContent("已核实 1/2 项");
    expect(screen.getByText("待核实：参与方式").parentElement).toHaveClass("sr-only");
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("待核实：参与方式").parentElement).not.toHaveClass("sr-only");
    expect(screen.getByText("待核实：参与方式")).toBeVisible();
    const search = event("join", "已检索", { tool_name: first.tool_name, data: { step_id: added.id } });
    const checking = event("check2", "正在核对检索证据", { tool_name: check.tool_name, status: "running" });
    view.rerender(<RunProcess streaming agent={run({ events: [...events, search, checking] })} />);
    expect(screen.getByText("步骤 2 / 2")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("已核实 1/2 项");
    expect(screen.getByRole("status")).toHaveTextContent("正在核对资料来源");
    expect(screen.getByRole("list", { name: "任务步骤" })).toHaveTextContent("查赛程已完成补查报名公告已完成");
    expect(view.container.textContent).not.toMatch(/内部建议|W1/);
    const verified = { ...checking, status: "done", message: "已核对", data: {
      decision: "answer", criteria_count: 2, supported_count: 2, missing_criteria: []
    } };
    const saved = run({ events: [...events, search, verified], plan: { ...plan, steps: [first, { ...added, status: "done" }] } });
    view.rerender(<RunProcess streaming={false} agent={saved} />);
    expect(screen.getByRole("status")).toHaveTextContent("已核实 2/2 项");
    expect(screen.queryByText(/待核实|已核实 1\/2/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "收起思考与执行过程" })).toHaveAttribute("aria-expanded", "true");
  });

  it("keeps partial delivery neutral and shows an unverified goal once, even when finalization failed", () => {
    const check = event("check", "准备交付部分结果", { tool_name: "web_evidence_check", data: {
      decision: "partial", criteria_count: 2, supported_count: 1, missing_criteria: ["参与方式"]
    } });
    const finish = event("finish", "已整理已有信息，任务仍有未完成部分", { tool_name: "agent_finalizer", status: "failed" });
    const contract = event("contract", "仍有任务条件未通过核验", {
      tool_name: "completion_validator", status: "failed", data: { verification: [
        { criterion_id: "evidence:1", status: "satisfied" }, { criterion_id: "evidence:2", status: "unverifiable" }
      ] }
    });
    const agent = run({ events: [check, finish, contract], status: "failed", stop_reason: "partial_result",
      error: { code: "web_evidence_incomplete", message: "参与方式", retryable: false } });
    const view = render(<RunProcess streaming={false} agent={agent} content="已确认时间。" />);
    expect(screen.getByRole("status")).toHaveTextContent("部分结果");
    expect(screen.getByRole("status")).toHaveTextContent("已核实 1/2 项");
    expect(screen.getByText("待核实：参与方式").parentElement).toHaveClass("web-evidence-progress");
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getAllByText(/参与方式/)).toHaveLength(1);
    expect(screen.getByText(finish.message)).toBeVisible();
    expect(screen.queryByText(contract.message)).not.toBeInTheDocument();
    expect(view.container).not.toHaveTextContent("失败");
    expect(view.container.querySelector('[data-status="error"]')).toBeNull();

    const other = { ...contract, data: { verification: [{ criterion_id: "file", status: "unsatisfied" }] } };
    view.rerender(<RunProcess streaming={false} agent={{ ...agent, events: [check, finish, other] }} />);
    expect(screen.getByText(contract.message)).toBeVisible();
  });

  it("keeps verified sources independent of a failed draft review without duplicating failure text", () => {
    const check = event("check", "已覆盖目标", { tool_name: "web_evidence_check", data: {
      decision: "answer", criteria_count: 2, supported_count: 2, missing_criteria: []
    } });
    const review = event("review", "草稿核验失败", { tool_name: "delivery_validator", status: "failed" });
    const agent = run({ events: [check, review], status: "failed", stop_reason: "partial_result",
      error: { code: "web_evidence_incomplete", message: "仅交付原文摘录", retryable: false } });
    render(<RunProcess streaming={false} agent={agent} content="仅交付原文摘录。" />);
    expect(screen.getByRole("status")).toHaveTextContent("部分结果来源已核实 2/2 项");
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const log = screen.getByRole("list", { name: "任务过程" });
    expect(within(log).getAllByRole("listitem")[1]).toHaveTextContent(/^草稿核验失败$/);
    expect(log.querySelector('[data-status="error"]')).toBeVisible();
  });

  it("does not infer partial delivery or verification from a failed run with sources", () => {
    const check = event("check", "未查到可靠资料", { tool_name: "web_evidence_check", data: {
      decision: "partial", criteria_count: 1, supported_count: 0, missing_criteria: ["报名"], source_count: 3
    } });
    const agent = run({ events: [check], status: "failed", error: { code: "web_evidence_incomplete", message: "未查到可靠资料", retryable: false } });
    render(<RunProcess streaming={false} agent={agent} />);
    expect(screen.getByRole("status")).toHaveTextContent("生成失败");
    expect(screen.getByRole("status")).toHaveTextContent("已核实 0/1 项");
    expect(screen.queryByText("部分结果")).not.toBeInTheDocument();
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
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const tasks = screen.getByRole("list", { name: "任务步骤" });
    const [notice, terms] = tasks.querySelectorAll<HTMLLIElement>(":scope > li");
    expect(notice).toHaveTextContent("查发布公告待执行");
    expect(notice).not.toHaveAttribute("aria-current");
    expect(terms).toHaveAttribute("aria-current", "step");
    expect(screen.getByRole("status")).toHaveTextContent("查生效条款");

    const check = event("evidence", "正在执行 task_evidence_check", {
      tool_name: "task_evidence_check", status: "running", data: { step_id: "terms" }
    });
    events.push(
      { ...search, status: "done", message: "已读取条款" },
      { ...search, tool_call_id: "previous-plan-search", status: "done", data: { step_id: "old" } },
      check
    );
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("查发布公告");
    expect(notice).toHaveTextContent("查发布公告待执行");

    const gap = "缺少官方生效日期";
    const decision = "证据不足，准备交付部分结果";
    events.push({ ...check, status: "done", message: gap,
      data: { step_id: "notice", decision: "partial", gap, query: "内部查询建议" } });
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("查发布公告");
    expect(notice).toHaveTextContent("查发布公告待执行");
    const log = screen.getByRole("list", { name: "任务过程" });
    expect(within(notice).getByText(decision)).toBeVisible();
    expect(within(terms).getByText("已读取条款")).toBeVisible();
    expect(within(log).queryByText("已读取条款")).toBeNull();
    expect(within(log).getAllByRole("listitem")).toHaveLength(1);
    expect(within(log).queryByText("内部查询建议")).not.toBeInTheDocument();

    const agent = run({ events, status: "failed", stop_reason: "partial_result",
      error: { code: "task_evidence_incomplete", message: gap, retryable: false } });
    view.rerender(<RunProcess streaming={false} agent={agent} content="已取得条款摘要。" />);
    expect(screen.getByRole("region", { name: "思考与执行过程" }).querySelector(".run-trace-summary")).toHaveTextContent("部分结果");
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
    expect(screen.getByRole("status")).toHaveTextContent("查生效条款");
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const tasks = screen.getByRole("list", { name: "任务步骤" });
    expect(tasks.children[1]).toHaveTextContent("查生效条款待执行");
  });

  it("tracks same-tool steps across two replans and restores the final plan from history", () => {
    const notice = { id: "notice", title: "查公告", tool_name: "search_public_web", risk: "read_only", status: "done" } as const;
    const terms = { ...notice, id: "terms", title: "查条款", status: "pending" } as const;
    const date = { ...terms, id: "date", title: "查生效日期" };
    const plan = { goal: "核实新规", route: "web", requires_confirmation: false, steps: [{ ...notice, status: "pending" as const }] };
    const first = { ...plan, steps: [notice, terms] };
    const second = { ...plan, steps: [notice, { ...terms, status: "done" as const }, date] };
    const events = [
      event("plan", "已规划步骤", { tool_name: "agent_planner", data: { plan } }),
      event("notice-search", "已查公告", { tool_name: notice.tool_name, data: { step_id: notice.id } }),
      event("evidence-replan-1", "已按证据缺口调整计划", {
        tool_name: "agent_planner", data: { evidence_replan: true, plan: first }
      })
    ];
    const view = render(<RunProcess streaming agent={run({ events: [...events] })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const rows = () => Array.from(screen.getByRole("list", { name: "任务步骤" }).children);
    expect(rows().map(row => row.firstElementChild?.textContent)).toEqual(["查公告已完成", "查条款待执行"]);

    const search = event("date-search", "正在查生效日期", {
      round: 3, tool_name: date.tool_name, status: "running", data: { step_id: date.id }
    });
    events.push(
      event("terms-search", "已查条款", { round: 2, tool_name: terms.tool_name, data: { step_id: terms.id } }),
      event("evidence-replan-2", "已按证据缺口调整计划", {
        round: 2, tool_name: "agent_planner", data: { evidence_replan: true, plan: second }
      }),
      search
    );
    view.rerender(<RunProcess streaming agent={run({ events: [...events] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("查生效日期");
    expect(rows().map(row => row.firstElementChild?.textContent)).toEqual(["查公告已完成", "查条款已完成", "查生效日期进行中"]);
    expect(rows()[2]).toHaveAttribute("aria-current", "step");

    const saved = run({ rounds: 3, events: [...events, { ...search, status: "done", message: "已查生效日期" }],
      plan: { ...second, steps: second.steps.map(step => ({ ...step, status: "done" })) } });
    const checkFinalPlan = () => {
      expect(rows().map(row => row.firstElementChild?.textContent)).toEqual(["查公告已完成", "查条款已完成", "查生效日期已完成"]);
      const log = screen.getByRole("list", { name: "任务过程" });
      expect(within(log).getAllByText("已按证据缺口调整计划")).toHaveLength(2);
    };
    view.rerender(<RunProcess streaming={false} agent={saved} />);
    checkFinalPlan();
    view.unmount();
    render(<RunProcess streaming={false} agent={saved} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    checkFinalPlan();
  });

  it("shows a partial evidence result when the run finishes with a verified subset", () => {
    const check = event("check", "证据不足，正在整理可核实的结果", { tool_name: "web_evidence_check", data: { decision: "partial" } });
    const view = render(<RunProcess streaming agent={run({ events: [check] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在处理");
    const agent = run({
      events: [check], status: "failed", stop_reason: "partial_result",
      error: { code: "web_evidence_incomplete", message: "缺少官方发布日期", retryable: false }
    });
    view.rerender(<RunProcess streaming={false} agent={agent} content="仍待核实：缺少官方发布日期。" />);
    expect(screen.getByRole("region", { name: "思考与执行过程" }).querySelector(".run-trace-summary")).toHaveTextContent("部分结果");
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
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const live = screen.getByRole("list", { name: "任务步骤" });
    expect(within(live).getByRole("listitem")).toHaveTextContent("替代计划待执行");
    expect(within(live).queryByText("原计划")).not.toBeInTheDocument();

    const plan = { goal: "查证", route: "web", requires_confirmation: false, steps: [{ ...replacement, status: "blocked" as const }] };
    const lateSearch = event("retry", "补查已完成", { tool_name: "search_public_web" });
    view.rerender(<RunProcess streaming={false} agent={run({ events: [...events, lateSearch], plan })} />);
    expect(screen.getByRole("button", { name: "收起思考与执行过程" })).toBeVisible();
    const terminal = screen.getByRole("list", { name: "任务步骤" });
    expect(within(terminal).getByRole("listitem")).toHaveTextContent("替代计划受阻");
  });

  it("keeps elapsed time outside the live status and formats whole minutes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-24T09:00:00Z"));
    const view = render(<RunProcess streaming agent={run({ started_at: "2026-11-24T09:00:00Z" })} />);
    expect(view.container.querySelector("[data-status=running] [data-slot=trace-icon]")).toHaveAttribute("aria-hidden", "true");
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.queryByText(/已用时/)).not.toBeInTheDocument();
    expect(screen.getByTitle("本轮任务耗时")).toHaveTextContent("2 秒");
    expect(screen.getByRole("status")).not.toHaveTextContent("秒");
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByTitle("本轮任务耗时")).toHaveTextContent("1 分 2 秒");
    view.rerender(<RunProcess streaming={false} />);
    expect(view.container).toBeEmptyDOMElement();
  });
  it("shows live internal phases immediately without adding empty execution nodes", () => {
    const classify = event("model-stage-classify", "正在理解你的请求", { tool_name: "agent_run_state", status: "running", data: { stage: "classify" } });
    const view = render(<RunProcess streaming agent={run({ events: [classify] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在理解你的请求");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    const plan = event("model-stage-plan", "正在规划步骤", { tool_name: "agent_run_state", status: "running", data: { stage: "plan" } });
    view.rerender(<RunProcess streaming agent={run({ events: [classify, { ...classify, status: "done" }, plan] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在梳理你的需求");
    const toggle = screen.getByRole("button", { name: "展开思考与执行过程" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(view.container.querySelectorAll(".lucide-sparkles")).toHaveLength(1);
    expect(screen.getByRole("list", { name: "任务过程" })).toBeVisible();
    const past = [{ ...classify, status: "done" as const, message: "已理解请求" }, { ...plan, status: "done" as const, message: "已完成规划" }];
    view.rerender(<RunProcess streaming agent={run({ events: past })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在处理");
    expect(screen.queryByText("尚未收到当前步骤进度")).not.toBeInTheDocument();
    const call = event("model-stage-execute", "正在等待模型响应", { tool_name: "agent_run_state", status: "running", data: { stage: "execute" } });
    view.rerender(<RunProcess streaming agent={run({ events: [...past, call] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在处理");
    view.rerender(<RunProcess streaming agent={run({ events: [...past, call] })} content="这是回答" />);
    expect(screen.getByRole("status")).toHaveTextContent("正在回答");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("shows an inline loading status without a disclosure before the first progress event", () => {
    render(<RunProcess streaming />);
    const process = screen.getByRole("region", { name: "思考与执行过程" });
    expect(within(process).queryByRole("button")).not.toBeInTheDocument();
    expect(process.querySelector("[data-status=running] [data-slot=trace-icon]")).toBeInTheDocument();
    expect(within(process).getByRole("status")).toBeVisible();
    expect(within(process).getByRole("status")).toHaveTextContent("正在分析");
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
    expect(screen.getByRole("status")).toHaveTextContent("正在处理");
    expect(screen.queryByText("尚未收到当前步骤进度")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("已读取知识库")).toBeVisible();
    view.rerender(<RunProcess streaming agent={agent} content="这是回答" />);
    expect(screen.getByRole("status")).toHaveTextContent("正在回答");
    const review = event("draft-review", "正在核对草稿", { tool_name: "delivery_validator", status: "running" });
    view.rerender(<RunProcess streaming agent={run({ events: [...agent.events, review] })} content="这是回答" />);
    expect(screen.getByRole("status")).toHaveTextContent("正在完善回答");
    expect(within(screen.getByRole("list", { name: "任务过程" })).getByText("正在核对草稿")).toBeVisible();
  });

  it("shows the current activity in the header and its expandable record", () => {
    const agent = run({ events: [event("search", "正在检索公开资料", { tool_name: "search_public_web", status: "running" })] });
    render(<RunProcess streaming agent={agent} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在查找相关资料");
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(within(screen.getByRole("list", { name: "任务过程" })).getByText("正在检索公开资料")).toBeVisible();
  });

  it("shows the specific tool task in the current execution header", () => {
    const agent = run({ events: [event("search", "正在检索：Python 异步任务", { tool_name: "search_public_web", status: "running" })] });
    render(<RunProcess streaming agent={agent} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(within(screen.getByRole("list", { name: "任务过程" })).getByText("正在检索：Python 异步任务")).toBeVisible();
    expect(screen.getByRole("region", { name: "思考与执行过程" }).querySelector(".run-trace-summary")).toHaveTextContent("Python 异步任务");
  });

  it("shows only the accessible waterfall animation during image generation", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-17T12:00:08Z"));
    const image = event("image", "正在生成图片", { tool_name: "image_generation", status: "running" });
    const view = render(<><RunProcess streaming agent={run({ started_at: "2026-10-17T12:00:00Z", events: [image] })} /><ImageGenerationProgress /></>);
    expect(screen.getByRole("status", { name: "正在生成图片" })).toHaveTextContent("");
    expect(view.container.querySelector(".image-generation-waterfall")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText("正在生成图片")).not.toBeInTheDocument();
    expect(screen.queryByText("已用时 8 秒")).not.toBeInTheDocument();
    expect(view.container.querySelector(".spinning")).toBeNull();
    expect(screen.queryByRole("button", { name: /思考与执行过程/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "任务过程" })).not.toBeInTheDocument();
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
    expect(screen.getByRole("region", { name: "思考与执行过程" }).querySelector(".run-trace-summary")).toHaveTextContent(review.message);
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
    expect(within(screen.getByRole("list", { name: "任务过程" })).getByText("生图服务超时")).toBeVisible();
  });

  it("removes image animation as soon as stopping is requested and keeps the cancelled outcome", () => {
    const image = event("image", "正在生成图片", { tool_name: "image_generation", status: "running" });
    const agent = run({ events: [image] });
    const view = render(<RunProcess streaming agent={agent} />);
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<RunProcess streaming stopping agent={agent} />);
    expect(view.container.querySelector(".image-generation-waterfall")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("正在停止");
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
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("已读取项目资料")).toBeVisible();
    expect(view.container.querySelector(".run-process-thought")).toBeNull();
    expect(view.container.textContent).not.toMatch(/Internal reasoning|Private deliberation|Now decide|已识别为/);
  });

  it("uses only a thinking status when no action has started", () => {
    render(<RunProcess streaming agent={run({ events: [event("thought", "Unfiltered deliberation", { status: "running" })] })} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在分析");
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
    fireEvent.click(screen.getByRole("button", { name: "读取资料 · 2 次" }));
    const firstRead = screen.getAllByText("已读取项目资料")[0];
    expect(screen.queryByText("正在搜索资料")).not.toBeInTheDocument();
    expect(completed.compareDocumentPosition(firstRead) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("现在核对来源的可信度。")).not.toBeInTheDocument();
    expect(screen.getAllByText("已读取项目资料")).toHaveLength(2);
    expect(firstRead.closest("li")?.querySelector(".lucide-book-open")).toBeInTheDocument();
  });

  it("shows public execution records as plain rows inside a single disclosure", () => {
    const search = event("search", "正在搜索资料", { tool_name: "search_public_web", status: "running" });
    render(<RunProcess streaming={false} agent={run({ duration_ms: 3200, events: [
      search,
      event("internal", "隐藏的内部阶段", { tool_name: "agent_run_state" }),
      { ...search, status: "failed", message: "搜索超时" },
      event("read", "已读取知识库", { tool_name: "get_library_context" }),
      event("write", "写入被阻止", { tool_name: "agent_tool", status: "blocked" })
    ] })} />);
    const toggle = screen.getByRole("button", { name: "展开思考与执行过程" });
    expect(screen.getByText("· 用时 3.2 秒")).toBeVisible();
    expect(toggle).not.toHaveTextContent(/执行记录|失败|受阻/);
    expect(screen.queryByRole("list", { name: "任务过程" })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    const log = screen.getByRole("list", { name: "任务过程" });
    expect(within(log).getByText("已读取知识库")).toBeVisible();
    expect(within(log).getByText("搜索超时")).toBeVisible();
    expect(within(log).queryByRole("button")).not.toBeInTheDocument();
  });

  it("keeps the user's collapsed choice while live events update", () => {
    const agent = run({ events: [event("read", "已读取资料", { tool_name: "get_library_context" })] });
    const view = render(<RunProcess agent={agent} streaming />);
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveAttribute("aria-expanded", "false");
    view.rerender(<RunProcess agent={{ ...agent, events: [event("read", "已读取两份资料", { tool_name: "get_library_context" })] }} streaming />);
    expect(screen.getByRole("button", { name: "展开思考与执行过程" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("已读取两份资料")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("已读取两份资料")).toBeVisible();
  });

  it("keeps an explicit expansion when the run ends and freezes its duration", () => {
    const agent = run({ events: [event("read", "已读取资料", { tool_name: "get_library_context" })] });
    const view = render(<RunProcess agent={agent} streaming />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    view.rerender(<RunProcess agent={{ ...agent, duration_ms: 389_000 }} streaming={false} />);
    const process = screen.getByRole("region", { name: "思考与执行过程" });
    expect(screen.getByRole("region", { name: "思考与执行过程" }).querySelector(".run-trace-summary")).toHaveTextContent("用时 6 分 29 秒");
    expect(screen.getByText("已读取资料")).toBeVisible();
    expect(process.querySelector(".spinning")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "收起思考与执行过程" }));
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
    expect(screen.getAllByText(label)).toHaveLength(1);
    expect(screen.queryByText(/用时 8 秒/)).not.toBeInTheDocument();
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
    expect(screen.getByText("已完成")).toBeVisible();
    expect(screen.queryByText(/用时/)).not.toBeInTheDocument();
  });

  it("uses persisted duration for a historical run rather than time since opening it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-11T03:00:00Z"));
    render(<RunProcess agent={run({ duration_ms: 61_500 })} streaming={false} />);
    expect(screen.getByRole("region", { name: "思考与执行过程" }).querySelector(".run-trace-summary")).toHaveTextContent("用时 1 分 2 秒");
    act(() => vi.advanceTimersByTime(120_000));
    expect(screen.getByRole("region", { name: "思考与执行过程" }).querySelector(".run-trace-summary")).toHaveTextContent("用时 1 分 2 秒");
  });

  it("counts the whole run across search and answer phases", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-11T03:00:11Z"));
    const agent = run({ started_at: "2026-10-11T03:00:00Z", events: [event("search", "正在查阅公开资料", { tool_name: "search_public_web", status: "running", started_at: "2026-10-11T03:00:09Z" })] });
    const view = render(<RunProcess agent={agent} streaming />);
    expect(screen.getByTitle("本轮任务耗时")).toHaveTextContent("11 秒");
    act(() => vi.advanceTimersByTime(4_000));
    const execute = event("execute", "正在等待模型响应", { tool_name: "agent_run_state", status: "running", data: { stage: "execute" } });
    view.rerender(<RunProcess agent={{ ...agent, events: [event("search", "已完成查阅", { tool_name: "search_public_web" }), execute] }} streaming content="回答正在生成" />);
    expect(screen.getByRole("status")).toHaveTextContent("正在回答");
    expect(screen.getByTitle("本轮任务耗时")).toHaveTextContent("15 秒");
    act(() => vi.advanceTimersByTime(2_000));
    expect(screen.getByTitle("本轮任务耗时")).toHaveTextContent("17 秒");
  });

  it("shows the stop request in the same process header", () => {
    const view = render(<RunProcess streaming stopping />);
    const process = screen.getByRole("region", { name: "思考与执行过程" });
    expect(within(process).getByRole("status")).toHaveTextContent("正在停止");
    expect(screen.getAllByText("正在停止")).toHaveLength(1);
    view.rerender(<RunProcess agent={run({ status: "cancelled", duration_ms: 3_000 })} streaming={false} />);
    expect(process.querySelector(".spinning")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "思考与执行过程" }).querySelector(".run-trace-summary")).toHaveTextContent("已停止");
  });
});


describe("execution record interaction", () => {
  it("keeps the citation failure in the public timeline", () => {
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
    expect(within(screen.getByRole("list", { name: "任务过程" })).queryByRole("button")).not.toBeInTheDocument();
  });

  it("does not repeat the draft warning already present in the answer", () => {
    render(<RunProcess streaming={false} content="草稿\n\n> 来源引用校验未完成，已保留原始草稿。" agent={run({ status: "failed",
      error: { code: "citation_validation_failed", message: "引用修正失败", retryable: false } })} />);
    expect(screen.getByText("引用校验未通过")).toBeVisible();
    expect(screen.queryByText(/展开执行节点可查看原因/)).not.toBeInTheDocument();
  });

  it("updates the public row without rendering tool payloads or per-row controls", () => {
    const running = event("search", "正在检索甲", { tool_name: "search_public_web", status: "running", data: { arguments: { api_key: "private-key" } } });
    const view = render(<RunProcess streaming agent={run({ events: [running] })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    const log = screen.getByRole("list", { name: "任务过程" });
    expect(within(log).getByText("正在检索甲")).toBeVisible();
    const done = { ...running, status: "done", message: "已检索甲", data: { debug: "private-debug" } };
    view.rerender(<RunProcess streaming agent={run({ events: [running, done] })} />);
    expect(within(log).getAllByRole("listitem")).toHaveLength(1);
    expect(within(log).getByText("已检索甲")).toBeVisible();
    expect(within(log).queryByRole("button")).not.toBeInTheDocument();
    expect(view.container.textContent).not.toMatch(/private-key|private-debug|api_key/);
  });

  it("keeps failed tools in the timeline when the answer contains their error", () => {
    const error = "检索服务连接超时";
    render(<RunProcess streaming={false} content={error} agent={run({ status: "failed", error: { code: "timeout", message: error, retryable: true }, events: [event("a", error, { tool_name: "search_public_web", status: "failed", duration_ms: 4200 })] })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(within(screen.getByRole("list", { name: "任务过程" })).getByText(error)).toBeVisible();
  });

  it("shows the public failure message without borrowing an unrelated run error", () => {
    const a = event("a", "搜索连接超时", { tool_name: "search_public_web", status: "failed" });
    const b = event("b", "已读取资料", { tool_name: "get_library_context" });
    render(<RunProcess streaming agent={run({ error: { code: "other", message: "另一处错误", retryable: false }, events: [a, b] })} />);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("搜索连接超时")).toBeVisible();
    expect(screen.queryByRole("button", { name: "展开已读取资料的执行说明" })).not.toBeInTheDocument();
    expect(screen.getByText("已读取资料")).toBeVisible();
    expect(screen.queryByText("这次调用未保留更多说明。")).not.toBeInTheDocument();
    expect(screen.queryByText("未记录")).not.toBeInTheDocument();
    expect(screen.queryByText("另一处错误")).not.toBeInTheDocument();
  });
});

describe("RunProcess diagnostics export", () => {
  const finished = run({ status: "failed", error: { code: "web_evidence_incomplete", message: "来源复核超时", retryable: false },
    events: [event("check", "来源复核超时", { tool_name: "web_evidence_check", status: "failed" })] });

  it("downloads the saved run's diagnostics as JSON and reports a failed request", async () => {
    const load = vi.fn().mockResolvedValueOnce({ run_id: "run-1", steps: [] }).mockRejectedValueOnce(new Error("404"));
    const createObjectURL = vi.fn((blob: Blob) => (void blob, "blob:diagnostics"));
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("run-diagnostics-42.json");
    });
    render(<RunDiagnosticsContext.Provider value={load}><RunProcess streaming={false} agent={finished} messageId={42} /></RunDiagnosticsContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    fireEvent.click(screen.getByRole("button", { name: "导出诊断" }));
    await vi.waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(load).toHaveBeenCalledWith(42);
    const downloaded = await new Promise<string>(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(createObjectURL.mock.calls[0][0]);
    });
    expect(JSON.parse(downloaded)).toEqual({ run_id: "run-1", steps: [] });
    fireEvent.click(screen.getByRole("button", { name: "导出诊断" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("诊断记录导出失败");
    click.mockRestore();
    vi.unstubAllGlobals();
  });

  it("offers export only for a finished, saved message when diagnostics can be loaded", () => {
    const load = vi.fn();
    const view = render(<RunDiagnosticsContext.Provider value={load}><RunProcess streaming={false} agent={finished} /></RunDiagnosticsContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.queryByRole("button", { name: "导出诊断" })).not.toBeInTheDocument();
    view.rerender(<RunDiagnosticsContext.Provider value={load}><RunProcess streaming agent={finished} messageId={42} /></RunDiagnosticsContext.Provider>);
    expect(screen.queryByRole("button", { name: "导出诊断" })).not.toBeInTheDocument();
    view.rerender(<RunProcess streaming={false} agent={finished} messageId={42} />);
    expect(screen.queryByRole("button", { name: "导出诊断" })).not.toBeInTheDocument();
    expect(load).not.toHaveBeenCalled();
  });
});
