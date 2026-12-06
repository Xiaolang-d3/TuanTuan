import { expect, seedFirstRunDone, test } from "./test-fixtures";
import type { AgentRunResult, ChatMessage } from "../src/features/chat/types";

type RunEvent = AgentRunResult["events"][number];
type EventFrame = { type: string; [key: string]: unknown };

// Playwright routes buffer response bodies. Give the real AG-UI client a readable
// response so each fixture phase can wait for its own browser assertion.
declare global {
  interface Window {
    pushFixtureEvents?: (frames: EventFrame[], close: boolean) => void;
  }
}

const createdAt = "2026-11-24T09:00:00Z";
const email = "react-progress@local.test";
const text = {
  web: { title: "公开资料核对", prompt: "查证公开公告与生效日期", steps: ["查公开公告", "验证生效日期"], expected: "取得官方日期",
    tool: "search_public_web", check: "web_evidence_check", checking: "正在核对检索证据", decision: "answer",
    checked: "证据已覆盖目标，准备整理回答", answer: "官方公告确认了生效日期。", gap: "" },
  local: { title: "本地资料核对", prompt: "从本地验收报告核对范围和记录", steps: ["查验收范围", "查签署记录"], expected: "取得签署确认页",
    tool: "search_library", check: "task_evidence_check", checking: "正在核对任务结果", decision: "partial",
    checked: "证据不足，准备交付部分结果", answer: "已核实报告中的验收范围。", gap: "缺少签署记录" }
};

for (const routeName of ["web", "local"] as const) {
  test(`ReAct progress and reopened history for ${routeName} tasks`, async ({ page, baseURL }, testInfo) => {
    const fixture = text[routeName];
    const partial = routeName === "local";
    const origin = new URL(baseURL!).origin;
    const userMessage = { id: 11, role: "user", content: fixture.prompt, created_at: createdAt } satisfies ChatMessage;
    const plan: NonNullable<AgentRunResult["plan"]> = {
      goal: fixture.prompt, route: partial ? "library_qa" : "web_research", requires_confirmation: false,
      steps: [
        { id: "primary", title: fixture.steps[0], tool_name: fixture.tool, status: "pending", risk: "read_only" },
        { id: "verify", title: fixture.steps[1], tool_name: fixture.tool, status: "pending", risk: "read_only",
          expected_result: fixture.expected, depends_on: ["primary"] }
      ]
    };
    const planner: RunEvent = { round: 0, tool_call_id: "plan", tool_name: "agent_planner", status: "done", message: "已规划步骤", data: { plan } };
    const first: RunEvent = { round: 1, tool_call_id: "first", tool_name: fixture.tool, status: "done", message: "首轮读取完成", data: { step_id: "primary" } };
    const second: RunEvent = { round: 2, tool_call_id: "second", tool_name: fixture.tool, status: "running", message: `正在执行 ${fixture.tool}`, data: { step_id: "verify" } };
    const secondFinished = { ...second, status: partial ? "failed" : "done", message: partial ? "未找到签署记录" : "补查已完成" };
    const checking: RunEvent = { round: 3, tool_call_id: "check", tool_name: fixture.check, status: "running", message: fixture.checking, data: { step_id: "verify" } };
    const checked = { ...checking, status: "done", message: fixture.checked, data: { ...checking.data, decision: fixture.decision, gap: fixture.gap } };
    const organizing: RunEvent = { round: 3, tool_call_id: "execution-final-answer", tool_name: "agent_finalizer",
      status: "running", message: "工具执行已结束，正在整理已有信息", data: {} };
    const reviewing: RunEvent = { round: 3, tool_call_id: "delivery-review-3",
      tool_name: partial ? "agent_delivery_review" : "delivery_validator", status: "running",
      message: partial ? "正在核对回复与来源" : "正在核对草稿", data: {} };
    const reviewed = { ...reviewing, status: partial ? "failed" : "done",
      message: partial ? "回复未通过核对，将交付原文摘录" : "草稿交付检查通过" };
    const organized = { ...organizing, status: partial ? "failed" : "done",
      message: partial ? "已整理已有信息，任务仍有未完成部分" : "已根据已有信息完成汇总" };
    const runStatus = partial ? "failed" : "done";
    const assistantMessage: ChatMessage = { id: 12, role: "assistant", content: fixture.answer, created_at: createdAt, payload: { agent: {
      provider: "fixture", platform: "local", rounds: 3, status: runStatus, duration_ms: 8000,
      events: [planner, first, secondFinished, checked, organizing, reviewed, organized],
      plan: { ...plan, steps: plan.steps.map((step, index) => ({ ...step, status: index === 1 && partial ? "failed" : "done" })) },
      ...(partial ? { stop_reason: "partial_result", error: { code: "task_evidence_incomplete", message: fixture.gap, retryable: false } } : {})
    } } };

    await seedFirstRunDone(page, email);
    await page.addInitScript(() => {
      sessionStorage.setItem("tuantuan-auth-token", "react-progress-fixture");
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const response = await originalFetch(input, init);
        if (!new URL(response.url).pathname.endsWith("/ag-ui")) return response;
        const stream = new ReadableStream<Uint8Array>({ start(controller) {
          window.pushFixtureEvents = (frames, close) => {
            controller.enqueue(new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")));
            if (close) controller.close();
          };
        } });
        return new Response(stream, { headers: response.headers });
      };
    });
    let run: { threadId: string; runId: string } | undefined;
    let persisted = false;
    const responses: Record<string, unknown> = {
      "/auth/me": { user: { id: 1, email, display_name: "验收用户", has_avatar: false } },
      "/system/database-status": { status: "ready", schema_version: 46, required_schema_version: 46 },
      "/conversations": [{ id: 1, title: fixture.title, status: "active", message_count: 2, task_status: "active", updated_at: createdAt }],
      "/agent/runs/current": { run: null },
      "/agent/capabilities": { configured: true, active_model_name: "fixture-model", tools: [] },
      "/attachments/config": { storage: "local", vision_enabled: false, checks: [] },
      "/presentations": { jobs: [], next_cursor: null }, "/document-reviews": { jobs: [] }
    };
    await page.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (!["fetch", "xhr"].includes(request.resourceType())) return route.continue();
      const path = url.pathname.replace(/^\/api(?=\/)/, "");
      if (path === "/ag-ui") {
        const body = request.postDataJSON();
        expect(body.messages.at(-1).content).toBe(fixture.prompt);
        run = { threadId: body.threadId, runId: body.runId };
        return route.fulfill({ contentType: "text/event-stream", body: "" });
      }
      if (path === "/chat/messages") return route.fulfill({ json: persisted ? [userMessage, assistantMessage] : [] });
      return route.fulfill({ status: path in responses ? 200 : 404, json: responses[path] ?? { detail: "Not found" } });
    });

    const custom = (value: RunEvent): EventFrame => ({ type: "CUSTOM", name: "tuantuan.agent_event", value });
    const push = (frames: EventFrame[], close = false) => page.evaluate(({ frames, close }) => window.pushFixtureEvents!(frames, close), { frames, close });
    await page.goto("/#/chat/1");
    await page.getByRole("textbox", { name: "输入消息", exact: true }).fill(fixture.prompt);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.waitForFunction(() => Boolean(window.pushFixtureEvents));
    const process = page.getByRole("region", { name: "思考与执行过程" });
    await expect(process.locator(".run-loading-indicator")).toBeVisible();
    await expect(process.getByRole("status")).toHaveClass("sr-only");
    await expect(process.getByRole("button")).toHaveCount(0);
    await expect(process).not.toContainText(/尚未收到当前步骤进度|正在发送|请求已接收/);
    await page.screenshot({ path: testInfo.outputPath("before-progress.png") });

    await push([{ type: "RUN_STARTED", ...run! }, { type: "CUSTOM", name: "tuantuan.user_message", value: userMessage },
      { type: "CUSTOM", name: "tuantuan.run_timing", value: { run_id: run!.runId, started_at: new Date().toISOString() } }]);
    await expect(process.locator(".run-elapsed")).toBeVisible();
    await expect(process.getByRole("status")).toHaveClass("sr-only");
    await expect(process).not.toContainText(/正在发送|请求已接收/);
    await push([custom(planner), custom(first), custom(second)]);
    const tasks = page.getByRole("region", { name: "任务步骤" });
    const rows = tasks.getByRole("listitem");
    const log = process.getByRole("region", { name: "执行记录，可滚动查看" });
    const records = log.locator("[data-tool-call]");
    await expect(rows).toHaveText([new RegExp(`${fixture.steps[0]}.*已完成`), new RegExp(`${fixture.steps[1]}.*进行中`)]);
    await expect(rows.nth(0)).not.toHaveAttribute("aria-current", "step");
    await expect(rows.nth(1)).toHaveAttribute("aria-current", "step");
    await expect(rows.nth(1)).toContainText(`预期结果：${fixture.expected}`);
    await expect(rows.nth(1)).toContainText(`依赖步骤：${fixture.steps[0]}`);
    await expect(process.getByRole("status")).toHaveText(`执行任务 · 正在进行：${fixture.steps[1]}`);
    await expect(log.getByRole("region", { name: "执行任务" })).toContainText(fixture.steps[1]);
    await expect(page.locator(".chat-composer").getByRole("region", { name: "任务步骤" })).toBeVisible();
    await expect(process.getByRole("region", { name: "任务步骤" })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("pinned-task-steps.png") });

    const stepToggle = tasks.locator("summary");
    const stepSummary = tasks.locator(".run-task-current");
    await expect(stepSummary).toBeHidden();
    await stepToggle.press("Enter");
    await expect(rows.nth(1)).toBeHidden();
    await expect(stepSummary.locator(".run-task-current-title")).toHaveText(fixture.steps[1]);
    await expect(stepSummary.locator(".run-task-status")).toHaveText("进行中");
    await page.screenshot({ path: testInfo.outputPath("pinned-task-steps-collapsed.png") });
    await push([custom(secondFinished), custom(checking)]);
    await expect(process.getByRole("status")).toHaveText(`核对与交付 · ${fixture.checking}`);
    await expect(tasks).toContainText(partial ? "已完成 1/2" : "已完成 2/2");
    await expect(stepSummary.locator(".run-task-status")).toHaveText(partial ? "失败" : "已完成");
    await expect(rows.nth(1)).toBeHidden();
    await stepToggle.click();
    await expect(rows.nth(1)).toBeVisible();
    await expect(rows.nth(1)).not.toHaveAttribute("aria-current", "step");
    await push([custom(checked)]);
    await expect(process.getByRole("status")).toHaveText(`核对与交付 · ${fixture.checked}`);
    await expect(records).toHaveText([/已规划 2 个步骤/, /首轮读取完成/, new RegExp(secondFinished.message), new RegExp(fixture.checked)]);

    await push([custom(organizing)]);
    await expect(process.getByRole("status")).toHaveText(`核对与交付 · ${organizing.message}`);
    await process.getByRole("button", { name: "收起思考与执行过程" }).click();
    await push([{ type: "TEXT_MESSAGE_START", messageId: "draft", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "draft", delta: fixture.answer },
      { type: "TEXT_MESSAGE_END", messageId: "draft" }, custom(reviewing)]);
    await expect(page.getByText(fixture.answer, { exact: true })).toBeVisible();
    await expect(process.getByRole("status")).toHaveText(`核对与交付 · ${reviewing.message}`);
    await expect(process.locator(".run-current-content")).toHaveText(`核对与交付 · ${reviewing.message}`);
    await expect(log).toBeHidden();
    await expect(tasks).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("reviewing-draft.png") });
    await process.getByRole("button", { name: "展开思考与执行过程" }).press("Enter");
    const activePhase = log.getByRole("region", { name: "核对与交付" });
    await expect(activePhase).toHaveAttribute("aria-current", "step");
    await expect(activePhase.getByText("进行中", { exact: false })).toBeVisible();
    await expect(activePhase.getByText(reviewing.message)).toBeVisible();
    await expect(process.getByRole("status")).toHaveClass("sr-only");
    await expect(process.locator(".run-current-content")).toHaveText("思考与执行过程");
    await process.screenshot({ path: testInfo.outputPath("run-phases.png") });
    await push([custom(reviewed), custom(organized)]);
    await expect(process.getByRole("status")).toHaveText(`核对与交付 · ${reviewed.message}`);

    persisted = true;
    await push([{ type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: runStatus, userMessage, assistantMessage } } },
      { type: "RUN_FINISHED", ...run! }], true);
    await expect(page.getByText(fixture.answer, { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText(fixture.answer, { exact: true })).toBeVisible();
    const reopen = process.getByRole("button", { name: "展开思考与执行过程" });
    await expect(reopen).toHaveAttribute("aria-expanded", "false");
    await expect(reopen).toContainText("用时 8s");
    await expect(log).toBeHidden();
    if (partial) await expect(reopen).toContainText("部分结果");
    await reopen.focus();
    await page.keyboard.press("Enter");
    await expect(rows.nth(1)).toContainText(partial ? "失败" : "已完成");
    await expect(process.getByRole("region", { name: "任务步骤" })).toBeVisible();
    await expect(records).toHaveText([/已规划 2 个步骤/, /首轮读取完成/, new RegExp(secondFinished.message), new RegExp(fixture.checked),
      new RegExp(organized.message), new RegExp(reviewed.message)]);
    if (partial) {
      await log.getByRole("button", { name: `展开${fixture.checked}的执行说明` }).click();
      await expect(log.getByText(`证据缺口：${fixture.gap}`)).toBeVisible();
      await expect(process.getByText("生成失败", { exact: true })).toHaveCount(0);
    }
  });
}
