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

for (const routeName of ["web", "local", "plain"] as const) {
  test(`ReAct progress and reopened history for ${routeName} tasks`, async ({ page, baseURL }, testInfo) => {
    const fixture = routeName === "plain" ? { ...text.local, prompt: "你好", answer: "你好，今天想聊点什么？" } : text[routeName];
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
    const extra: RunEvent[] = partial ? [] : [{ ...second, tool_call_id: "extra", status: "done", message: "已查阅公告",
      data: { step_id: "verify", query: "公告日期", sources: [
        { title: "实施公告", url: "https://example.org/news", evidence_excerpt: "公告自发布之日起施行。" },
        { title: "政策解读", url: "https://example.com/info", snippet: "关于实施日期的说明。" }
      ] } }];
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
      events: [planner, first, ...followUp, secondFinished, ...extra, checked, organizing, reviewed, organized],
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
    if (routeName === "plain") {
      const reply = page.getByRole("region", { name: "输出结果" });
      const offset = () => reply.evaluate(node => node.getBoundingClientRect().top - node.closest(".assistant")!.getBoundingClientRect().top);
      await push([{ type: "TEXT_MESSAGE_START", messageId: "plain", role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "plain", delta: fixture.answer }]);
      await expect(reply).toHaveText(fixture.answer);
      await expect(process).toHaveCSS("position", "absolute");
      const start = await offset();
      assistantMessage.payload = { agent: { provider: "fixture", platform: "local", rounds: 1, status: "done", events: [] } };
      persisted = true;
      await push([{ type: "TEXT_MESSAGE_END", messageId: "plain" },
        { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } },
        { type: "RUN_FINISHED", ...run! }], true);
      await expect(process).toHaveCount(0);
      await expect(reply).toHaveText(fixture.answer);
      await expect.poll(offset).toBe(start);
      await expect.poll(messageEdges).toEqual(initialEdges);
      await page.screenshot({ path: testInfo.outputPath("plain.png") });
      await page.reload();
      await expect(reply).toHaveText(fixture.answer);
      await expect(process).toHaveCount(0);
      return;
    }
    await push([custom(planner), custom(first), ...followUp.map(custom), custom(second)]);
    const toggle = process.getByRole("button", { name: /^(展开|收起)思考与执行过程$/ });
    const progress = process.getByRole("status");
    await expect(progress).toHaveText(partial ? fixture.steps[1] : "验证生效日期来源已核实 1/2 项待核实：生效日期");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    const summary = process.locator(".run-trace-summary");
    await expect.poll(() => summary.evaluate(node => node.clientHeight)).toBeLessThanOrEqual(44);
    await expect(summary.getByText("已完成 1 / 2 步")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("running-collapsed.png") });
    await toggle.press("Enter");
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveCSS("outline-style", "none");
    await expect(toggle).toHaveCSS("box-shadow", "none");
    await expect(toggle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(toggle.locator("svg")).toHaveCSS("stroke-width", "3.5px");
    const tasks = process.getByRole("list", { name: "任务步骤" });
    const rows = tasks.locator(":scope > li");
    const log = process.getByRole("list", { name: "任务过程" });
    const records = log.getByRole("listitem");
    const details = rows.nth(1).getByRole("list", { name: `${fixture.steps[1]}的记录` });
    await expect(rows).toHaveText([new RegExp(`${fixture.steps[0]}.*已完成`), new RegExp(`${fixture.steps[1]}.*进行中`)]);
    await expect(rows.nth(0)).not.toHaveAttribute("aria-current", "step");
    await expect(rows.nth(1)).toHaveAttribute("aria-current", "step");
    await expect(tasks.getByRole("button")).toHaveCount(0);
    await expect(rows.first().getByText(first.message)).toBeVisible();
    await expect(log).toHaveCount(0);
    await expect(page.locator(".chat-composer").getByRole("list", { name: "任务步骤" })).toHaveCount(0);
    await expect(process.locator(".lucide-sparkles")).toHaveCount(1);
    await expect(tasks.locator(partial ? ".lucide-book-open" : ".lucide-search").first()).toBeVisible();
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
    await expect(summary.locator('[data-slot="trace-title"]')).not.toHaveCSS("animation-name", /run-trace-shimmer/);
    await expect(rows.nth(1).locator(':scope > [data-slot="trace-line"] > [data-slot="trace-icon"]')).toHaveCSS("animation-name", "trace-pulse");
    await page.setViewportSize(desktop);

    await summary.click({ position: { x: 12, y: 12 } });
    await expect(rows.nth(1)).toBeHidden();
    await expect(summary.locator('[data-slot="trace-title"]')).toHaveCSS("animation-name", /run-trace-shimmer/);
    await push([custom(secondFinished), ...extra.map(custom), custom(checking)]);
    await expect(progress).toHaveText(partial ? "正在检查结果" : "正在核对资料来源来源已核实 1/2 项待核实：生效日期");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.press("Enter");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1)).toContainText(partial ? "失败" : "已完成");
    await expect(rows.nth(1)).not.toHaveAttribute("aria-current", "step");
    await expect(details.getByText(fixture.checking)).toBeVisible();
    await push([custom(checked)]);
    const checkedRecords = [...followUp.map(event => new RegExp(event.message)),
      partial ? new RegExp(secondFinished.message) : /搜索公开资料 · 2 次/, new RegExp(fixture.checked)];
    await expect(details.getByRole("listitem")).toHaveText(checkedRecords);
    await expect(process.getByText("已规划 2 个步骤")).toHaveCount(0);
    if (!partial) await expect(progress.locator(".web-evidence-progress")).toHaveText("步骤 2 / 2来源已核实 2/2 项");

    await push([custom(organizing)]);
    await expect(log.getByText(organizing.message)).toBeVisible();
    await process.getByRole("button", { name: "收起思考与执行过程" }).click();
    await push([{ type: "TEXT_MESSAGE_START", messageId: "draft", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "draft", delta: fixture.answer },
      { type: "TEXT_MESSAGE_END", messageId: "draft" }, custom(reviewing)]);
    await expect(page.getByText(fixture.answer, { exact: true })).toHaveCount(0);
    await expect(progress).toHaveText(partial ? "正在确认引用是否准确" : "正在完善回答来源已核实 2/2 项");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.press("Enter");
    await expect(log.getByText(reviewing.message)).toBeVisible();
    await push([custom(reviewed), custom(organized)]);
    await expect(log.getByText(reviewed.message)).toBeVisible();

    persisted = true;
    await push([{ type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: runStatus, userMessage, assistantMessage } } },
      { type: "RUN_FINISHED", ...run! }], true);
    await expect(page.getByText(fixture.answer, { exact: true })).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(log.getByText(reviewed.message)).toBeVisible();
    await expect.poll(messageEdges).toEqual(initialEdges);
    await page.screenshot({ path: testInfo.outputPath("completed-open.png") });
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    if (!partial) {
      await expect(summary.locator(".trace-sites .web-source-icon")).toHaveCount(2);
      await expect(summary.locator(".trace-stats")).toHaveCount(0);
      await page.mouse.move(0, 0);
      await toggle.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await expect(toggle).toBeFocused();
      await expect(page.getByRole("tooltip")).toContainText("实施公告");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("tooltip")).toBeHidden();
      await toggle.hover();
      await expect(page.getByRole("tooltip")).toContainText("实施公告");
      await page.screenshot({ path: testInfo.outputPath("source-preview.png") });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("tooltip")).toBeHidden();
    }
    await page.screenshot({ path: testInfo.outputPath("completed-collapsed.png") });
    await page.reload();
    await expect(page.getByText(fixture.answer, { exact: true })).toBeVisible();
    const reopen = process.getByRole("button", { name: "展开思考与执行过程" });
    await expect(reopen).toHaveAttribute("aria-expanded", "false");
    await expect(progress).toHaveText(partial ? "部分结果· 用时 8 秒" : "已完成· 用时 8 秒 · 3 次搜索 · 2 个来源步骤 2 / 2来源已核实 2/2 项");
    if (partial) {
      await expect(summary).toHaveText("部分结果· 用时 8 秒已完成 1 / 2 步");
      await expect(process.getByText(fixture.gap)).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("partial.png") });
    }
    if (!partial) await expect(summary.locator(".trace-sites")).toHaveAttribute("aria-hidden", "true");
    await expect(log).toBeHidden();
    await reopen.focus();
    await page.keyboard.press("Enter");
    await expect(rows.nth(1)).toContainText(partial ? "失败" : "已完成");
    await expect(process.getByRole("list", { name: "任务步骤" })).toBeVisible();
    await expect(records).toHaveText([new RegExp(organized.message), new RegExp(reviewed.message)]);
    if (!partial) {
      await expect(rows.first().getByText(first.message)).toHaveCount(0);
      await process.getByRole("button", { name: "查看之前的 4 条记录" }).click();
    }
    await expect(rows.first().getByText(first.message)).toBeVisible();
    await expect(details.getByRole("listitem")).toHaveText(checkedRecords);
    if (!partial) {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await expect(process).toBeVisible();
      await details.getByRole("button", { name: "搜索公开资料 · 2 次" }).press("Enter");
      await expect(details.getByText(secondFinished.message)).toBeVisible();
      await expect(details.getByText(/已查阅公告 · 公告日期/)).toBeVisible();
      await process.getByRole("button", { name: "预览 2 个来源" }).press("Enter");
      await expect(process.getByText("公告自发布之日起施行。")).toBeVisible();
      await expect(process.locator(".trace-sites .web-source-icon")).toHaveCount(2);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
      await page.screenshot({ path: testInfo.outputPath("history-dark-mobile.png") });
      await page.setViewportSize(desktop);
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await process.screenshot({ path: testInfo.outputPath("sources.png") });
      await process.getByRole("button", { name: /政策解读/ }).click();
      await expect(page.getByRole("link", { name: "政策解读" })).toHaveAttribute("aria-current", "true");
      await expect(page.locator(".research-evidence")).toContainText("仅有搜索摘要");
    }
    if (partial) {
      await expect(details.getByText(fixture.checked)).toBeVisible();
      await expect(process.getByText("生成失败", { exact: true })).toHaveCount(0);
    }
  });
}
