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
    const followUp: RunEvent[] = partial ? [] : [{ ...checking, round: 1, tool_call_id: "first-check", status: "done",
      message: "已确认公告，继续查生效日期", data: { step_id: "verify", decision: "search", criteria_count: 2,
        supported_count: 1, missing_criteria: ["生效日期"] } }];
    const checked = { ...checking, status: "done", message: fixture.checked, data: { ...checking.data, decision: fixture.decision,
      gap: fixture.gap, ...(partial ? {} : { criteria_count: 2, supported_count: 2, missing_criteria: [] }) } };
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
      events: [planner, first, ...followUp, secondFinished, checked, organizing, reviewed, organized],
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
    await expect(process.getByRole("status")).toHaveText("正在分析");
    await expect(process.getByRole("button")).toHaveCount(0);
    await expect(process).not.toContainText(/尚未收到当前步骤进度|正在发送|请求已接收/);
    const messageEdges = () => page.locator(".chat-thread-content").evaluate(column => [
      column.querySelector(".message.assistant")!.getBoundingClientRect().left,
      column.querySelector(".message.user")!.getBoundingClientRect().right
    ]);
    const initialEdges = await messageEdges();
    await page.screenshot({ path: testInfo.outputPath("before-progress.png") });

    await push([{ type: "RUN_STARTED", ...run! }, { type: "CUSTOM", name: "tuantuan.user_message", value: userMessage },
      { type: "CUSTOM", name: "tuantuan.run_timing", value: { run_id: run!.runId, started_at: new Date().toISOString() } }]);
    await expect(process).not.toContainText("已用时");
    await expect(process).not.toContainText(/正在发送|请求已接收/);
    await push([custom(planner), custom(first), ...followUp.map(custom), custom(second)]);
    const toggle = process.locator('[data-slot="trace-collapsible-trigger"]');
    const progress = process.getByRole("status");
    await expect(progress).toHaveText(partial ? fixture.steps[1] : "验证生效日期步骤 1 / 2来源已核实 1/2 项待核实：生效日期");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    const summary = process.locator(".run-trace-summary");
    await expect.poll(() => summary.evaluate(node => node.clientHeight)).toBeLessThanOrEqual(44);
    await page.screenshot({ path: testInfo.outputPath("running-collapsed.png") });
    await toggle.press("Enter");
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveCSS("outline-style", "none");
    await expect(toggle).toHaveCSS("box-shadow", "none");
    await expect(toggle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(toggle.locator("svg")).toHaveCSS("stroke-width", "3.5px");
    const tasks = process.getByRole("list", { name: "任务步骤" });
    const rows = tasks.getByRole("listitem");
    const log = process.getByRole("list", { name: "任务过程" });
    const records = log.getByRole("listitem");
    await expect(rows).toHaveText([new RegExp(`${fixture.steps[0]}.*已完成`), new RegExp(`${fixture.steps[1]}.*进行中`)]);
    await expect(rows.nth(0)).not.toHaveAttribute("aria-current", "step");
    await expect(rows.nth(1)).toHaveAttribute("aria-current", "step");
    await expect(log.getByRole("button")).toHaveCount(0);
    await expect(page.locator(".chat-composer").getByRole("list", { name: "任务步骤" })).toHaveCount(0);
    await expect(process.locator(".lucide-sparkles")).toHaveCount(1);
    await expect(log.locator(partial ? ".lucide-book-open" : ".lucide-search").first()).toBeVisible();
    expect(await messageEdges()).toEqual(initialEdges);
    await page.screenshot({ path: testInfo.outputPath("running-expanded.png") });
    const desktop = page.viewportSize()!;
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(process.getByTitle("本轮任务耗时")).toBeVisible();
    await expect.poll(() => process.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await expect(toggle).toBeInViewport();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(summary.locator('[data-slot="trace-title"]')).toHaveCSS("animation-name", "none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect(summary.locator('[data-slot="trace-title"]')).toHaveCSS("animation-name", /run-trace-shimmer/);
    await page.setViewportSize(desktop);

    await toggle.press("Enter");
    await expect(rows.nth(1)).toBeHidden();
    await push([custom(secondFinished), custom(checking)]);
    await expect(progress).toHaveText(partial ? fixture.steps[1] : "正在核对检索证据步骤 2 / 2来源已核实 1/2 项待核实：生效日期");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.press("Enter");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1)).toContainText(partial ? "失败" : "已完成");
    await expect(rows.nth(1)).not.toHaveAttribute("aria-current", "step");
    await expect(log.getByText(fixture.checking)).toBeVisible();
    await push([custom(checked)]);
    const checkedRecords = [/已规划 2 个步骤/, /首轮读取完成/, ...followUp.map(event => new RegExp(event.message)),
      new RegExp(secondFinished.message), new RegExp(fixture.checked)];
    await expect(records).toHaveText(checkedRecords);
    if (!partial) await expect(progress.locator(".web-evidence-progress")).toHaveText("步骤 2 / 2来源已核实 2/2 项");

    await push([custom(organizing)]);
    await expect(log.getByText(organizing.message)).toBeVisible();
    await process.getByRole("button", { name: "收起思考与执行过程" }).click();
    await push([{ type: "TEXT_MESSAGE_START", messageId: "draft", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "draft", delta: fixture.answer },
      { type: "TEXT_MESSAGE_END", messageId: "draft" }, custom(reviewing)]);
    await expect(page.getByText(fixture.answer, { exact: true })).toHaveCount(0);
    await expect(progress).toHaveText(partial ? fixture.steps[1] : "正在核对草稿步骤 2 / 2来源已核实 2/2 项");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.press("Enter");
    await expect(log.getByText(reviewing.message)).toBeVisible();
    await push([custom(reviewed), custom(organized)]);
    await expect(log.getByText(reviewed.message)).toBeVisible();

    persisted = true;
    await push([{ type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: runStatus, userMessage, assistantMessage } } },
      { type: "RUN_FINISHED", ...run! }], true);
    await expect(page.getByText(fixture.answer, { exact: true })).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.poll(messageEdges).toEqual(initialEdges);
    await page.screenshot({ path: testInfo.outputPath("completed-collapsed.png") });
    await page.reload();
    await expect(page.getByText(fixture.answer, { exact: true })).toBeVisible();
    const reopen = process.getByRole("button", { name: "展开思考与执行过程" });
    await expect(reopen).toHaveAttribute("aria-expanded", "false");
    await expect(process.locator(".run-trace-summary")).toHaveText(partial ? "部分结果步骤 1 / 2" : "已完成· 用时 8 秒步骤 2 / 2来源已核实 2/2 项");
    await expect(log).toBeHidden();
    await reopen.focus();
    await page.keyboard.press("Enter");
    await expect(rows.nth(1)).toContainText(partial ? "失败" : "已完成");
    await expect(process.getByRole("list", { name: "任务步骤" })).toBeVisible();
    await expect(records).toHaveText([...checkedRecords, new RegExp(organized.message), new RegExp(reviewed.message)]);
    if (!partial) {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await expect(process).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
      await page.screenshot({ path: testInfo.outputPath("history-dark-mobile.png") });
    }
    if (partial) {
      await expect(log.getByText(fixture.checked)).toBeVisible();
      await expect(process.getByText("生成失败", { exact: true })).toHaveCount(0);
    }
  });
}
