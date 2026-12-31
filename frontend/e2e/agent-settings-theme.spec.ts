import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { defaultAgentSettings } from "../src/constants";
import { expect, test } from "./test-fixtures";

const date = new Date().toISOString().slice(0, 10);
const createdAt = `${date}T08:00:00Z`;
const operations = {
  window_days: 7, generated_at: createdAt, freshness_at: createdAt,
  summary: { total_runs: 1, successful_runs: 1, failed_runs: 0, waiting_runs: 0, cancelled_runs: 0,
    success_rate: 100, total_tool_calls: 1, average_rounds: 2, model_requests: 2,
    model_success_rate: 100, model_p95_latency_ms: 1800, total_tokens: 290 },
  status_breakdown: [{ status: "done", count: 1 }],
  trend: [{ date, label: date.slice(5), total: 1, done: 1, failed: 0, waiting_user: 0, cancelled: 0 }],
  tool_breakdown: [{ name: "public_web_search", label: "公开搜索", count: 1, failed: 0 }],
  route_breakdown: [], matching_runs: 1,
  recent_runs: [{ id: "message-1", message_id: 1, conversation_id: 1, conversation_available: true,
    conversation_title: "供应商资料核对", task_id: null, status: "done", stop_reason: "completed",
    provider: "local", platform: "manual", route: "web_search", goal: "核对公开报价",
    rounds: 2, tool_call_count: 1, tools: ["公开搜索"], error_code: "", error_message: "", created_at: createdAt }],
  coverage: { run_source: "messages", model_source: "events", precise_run_latency: false, tokens_attributed_to_run: false }
};

for (const theme of ["dark", "light", "blue"]) {
  test(`Agent settings uses the ${theme} palette`, async ({ page, baseURL }) => {
    await page.addInitScript(value => {
      localStorage.setItem("tuantuan-theme", value);
      sessionStorage.setItem("tuantuan-auth-token", "theme-e2e-token");
    }, theme);
    await page.setViewportSize({ width: 1280, height: 1000 });
    const responses: Record<string, unknown> = {
      "/auth/me": { user: { id: 1, email: "theme@local.test", display_name: "主题验收", has_avatar: false } },
      "/system/database-status": { status: "ready", schema_version: 31, required_schema_version: 31 },
      "/agent/settings": defaultAgentSettings,
      "/agent/kernels": {
        choices: [{ id: "tuantuan", name: "团团内核", available: true, reason: "" }],
        default_kernel: "tuantuan"
      },
      "/attachments/config": { storage: "local", vision_enabled: false, checks: [] },
      "/library": { profile: { name: "", privacy_mode: "redacted" }, facts: [], sources: [], folders: [], collections: [] },
      "/agent/capabilities": { configured: true, active_model_name: "example-model", tools: [] },
      "/agent/model-connections": { connections: [], profiles: [], default_profile_id: null },
      "/agent/operations": operations,
      "/conversations": [],
      "/chat/messages": [],
      "/agent/runs/current": { run: null }
    };
    await page.route(`${baseURL}/**`, route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/" || path.startsWith("/assets/") || /\.[a-z0-9]+$/i.test(path)) return route.continue();
      return path in responses ? route.fulfill({ json: responses[path] }) : route.fulfill({ status: 404 });
    });
    await page.goto("/#/settings/runs");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const dashboard = page.locator(".agent-operations-card");
    const colors = await page.locator("html").evaluate(root => {
      const style = getComputedStyle(root);
      const sample = document.createElement("span");
      root.append(sample);
      const result = Object.fromEntries(["surface", "surface-emphasis", "text-muted", "info-soft"].map(name => {
        sample.style.color = style.getPropertyValue(`--color-${name}`).trim();
        return [name, getComputedStyle(sample).color];
      }));
      sample.remove();
      return result;
    });
    await expect(dashboard.locator(".settings-group-panel").first()).toHaveCSS("background-color", colors.surface);
    await page.goto("/#/settings");
    await expect(page.getByRole("combobox", { name: "新对话默认内核" })).toHaveValue("tuantuan");
    await page.goto("/#/settings/runs");
    await expect(dashboard.locator(".settings-group-header p").first()).toHaveCSS("color", colors["text-muted"]);
    await expect(dashboard.locator(".agent-window-switch .active")).toHaveCSS("background-color", colors["surface-emphasis"]);
    await expect(dashboard.locator(".agent-run-log .ui-status-info")).toHaveCSS("background-color", colors["info-soft"]);
    await dashboard.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(dashboard.getByText("运行目标", { exact: true })).toBeVisible();

    const output = process.env.AGENT_THEME_SCREENSHOTS;
    if (output) {
      await mkdir(output, { recursive: true });
      await page.locator(".settings-runs").screenshot({ path: resolve(output, `agent-settings-${theme}.png`), animations: "disabled" });
    }
    await page.setViewportSize({ width: 375, height: 900 });
    await expect.poll(() => dashboard.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  });
}
