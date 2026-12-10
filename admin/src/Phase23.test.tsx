import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ModelsPage } from "./ModelsPage";
import { SettingsPage } from "./SettingsPage";
import { SystemPage } from "./SystemPage";
import { UsagePage } from "./UsagePage";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

test("UsagePage 支持 90 天与自定义区间、趋势指标切换、Hash 查询预填与 CSV 导出", async () => {
  window.location.hash = "#/usage?q=user%40example.com";
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/admin/usage/export")) {
      return new Response("csv-content", { status: 200, headers: { "Content-Type": "text/csv" } });
    }
    return Response.json({
      start_date: "2026-09-12",
      end_date: "2026-12-10",
      summary: { calls: 42, errors: 2, success_rate: 95.2, input_tokens: 1000, output_tokens: 500, cost_usd: 0.12, avg_latency_ms: 180 },
      daily: [
        { day: "2026-12-09", calls: 12, errors: 1, input_tokens: 300, output_tokens: 150, cost_usd: 0.04 },
        { day: "2026-12-10", calls: 30, errors: 1, input_tokens: 700, output_tokens: 350, cost_usd: 0.08 },
      ],
      rows: [{ user_id: 2, email: "user@example.com", profile_id: "platform:p1", model_name: "gpt-4.1", calls: 42, errors: 2, input_tokens: 1000, output_tokens: 500, cost_usd: 0.12 }],
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:csv"), revokeObjectURL: vi.fn() }));

  render(<UsagePage />);
  await screen.findByRole("img", { name: "平台每日调用趋势图" });
  expect((screen.getByLabelText("筛选用量") as HTMLInputElement).value).toBe("user@example.com");

  fireEvent.click(screen.getByRole("tab", { name: "Token" }));
  screen.getByText("1.1K");

  fireEvent.change(screen.getByLabelText("统计周期"), { target: { value: "90" } });
  await waitFor(() => expect(calls.some((url) => url.includes("/admin/usage/report?days=90"))).toBe(true));

  fireEvent.change(screen.getByLabelText("统计周期"), { target: { value: "0" } });
  fireEvent.change(screen.getByLabelText("开始日期"), { target: { value: "2026-11-01" } });
  fireEvent.change(screen.getByLabelText("结束日期"), { target: { value: "2026-11-15" } });
  fireEvent.click(screen.getByRole("button", { name: "查询" }));
  await waitFor(() => expect(calls.some((url) => url.includes("start=2026-11-01&end=2026-11-15"))).toBe(true));

  fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));
  await waitFor(() => expect(calls.some((url) => url.includes("/admin/usage/export"))).toBe(true));
});

test("SettingsPage 支持吸底脏状态提示、保存并发送测试告警与脱敏 Webhook 预览", async () => {
  const basePolicy = {
    registration_open: true,
    allow_platform_models_for_users: true,
    global_daily_call_limit: null,
    global_daily_token_limit: null,
    global_daily_cost_limit_usd: null,
    user_daily_call_limit: null,
    user_daily_token_limit: null,
    announcement_enabled: false,
    announcement_title: "",
    announcement_body: "",
    announcement_level: "info",
    alert_enabled: false,
    alert_error_rate_threshold: 20,
    alert_min_calls: 10,
    alert_window_minutes: 15,
    alert_cooldown_minutes: 30,
    alert_channel: "webhook",
    alert_webhook_configured: true,
    alert_webhook_url_preview: "https://hooks.example.test/***",
    alert_qq_app_id: "",
    alert_qq_group_openid: "",
    alert_qq_secret_configured: false,
  };
  let savedCount = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/admin/policy") && init?.method === "PUT") {
      savedCount += 1;
      const body = JSON.parse(String(init.body));
      return Response.json({ ...basePolicy, ...body });
    }
    if (url.endsWith("/admin/policy")) return Response.json(basePolicy);
    if (url.includes("/admin/alerts/history")) return Response.json([]);
    if (url.endsWith("/admin/alerts/test")) {
      return Response.json({ id: 1, channel: "webhook", status: "sent", error_rate: 0, calls: 0, errors: 0, message: "测试通过", created_at: "2026-12-10 06:00:00" });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<SettingsPage />);
  await screen.findByText("访问与配额防刷");
  screen.getByPlaceholderText(/hooks\.example\.test/);

  fireEvent.change(screen.getByLabelText("单用户每日调用上限"), { target: { value: "50" } });
  await screen.findByText("有未保存的策略更改");

  fireEvent.click(screen.getByRole("button", { name: "保存并发送测试告警" }));
  await waitFor(() => expect(savedCount).toBe(1));
  await screen.findAllByText("测试告警发送成功");
  screen.getByText("测试通过");
});

test("ModelsPage 支持切换到备用降级路由 Tab 并维护有序备用模型", async () => {
  const catalog = {
    connections: [{ id: "c1", name: "OpenAI", model_base_url: "https://api.openai.com/v1", model_protocol: "openai", enabled: true, revision: 1, api_key_configured: true }],
    profiles: [
      { id: "p1", connection_id: "c1", model_name: "gpt-4.1", name: "gpt-4.1", enabled: true, revision: 1, supported_purposes: ["chat"], output_types: ["chat"] },
      { id: "p2", connection_id: "c1", model_name: "gpt-4.1-mini", name: "gpt-4.1-mini", enabled: true, revision: 1, supported_purposes: ["chat"], output_types: ["chat"] },
    ],
    default_profile_id: null,
    purpose_defaults: { chat: "p1", image: null, vision: null },
    purpose_version: 1,
  };
  const fallback = {
    enabled: false,
    fallback_profile_ids: [],
    context_window_profile_ids: [],
    content_policy_profile_ids: [],
    retry_policy: { timeout: 0, rate_limit: 0, server_error: 0 },
    allowed_fails: 3,
    cooldown_seconds: 60,
    revision: 0,
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/admin/model/catalog")) return Response.json(catalog);
    if (url.includes("/admin/model/health")) return Response.json({});
    if (url.endsWith("/admin/model/fallbacks") && init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      return Response.json({ ...fallback, ...body, revision: 1 });
    }
    if (url.endsWith("/admin/model/fallbacks")) return Response.json(fallback);
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<ModelsPage />);
  await screen.findByText("平台默认模型");
  fireEvent.click(screen.getByRole("tab", { name: "备用降级路由" }));
  await screen.findByText(/启用平台故障自动降级/);

  fireEvent.click(screen.getByLabelText("启用平台故障自动降级"));
  fireEvent.change(screen.getByLabelText("添加通用备用模型"), { target: { value: "p2" } });
  fireEvent.click(screen.getByRole("button", { name: "保存备用路由" }));
  await screen.findAllByText("平台备用路由配置已保存");
});

test("SystemPage 审计检索不触发存储扫描，支持独立重新扫描与清理", async () => {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/admin/system")) return Response.json({ version: "2.0.0", instance_id: "web", database: { status: "ready", schema_version: 47 } });
    if (url.includes("/admin/storage/cleanup") && init?.method === "POST") {
      return Response.json({ deleted_model_events: 5, deleted_auth_records: 2, skipped_locked_dbs: 0, freed_bytes: 512, after_bytes: 1536 });
    }
    if (url.includes("/admin/storage")) {
      return Response.json({
        total_bytes: 2048, auth_db_bytes: 512, platform_db_bytes: 512, avatars_bytes: 0, workspaces_total_bytes: 1024,
        workspaces: [{ user_id: 2, email: "alice@example.com", total_bytes: 1024, db_bytes: 512, attachments_bytes: 512, other_bytes: 0 }],
      });
    }
    if (url.includes("/admin/audit-logs/export")) {
      return new Response("audit-csv", { status: 200, headers: { "Content-Type": "text/csv" } });
    }
    if (url.includes("/admin/audit-logs")) {
      return Response.json({ items: [], total: 0, limit: 20, offset: 0 });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:audit"), revokeObjectURL: vi.fn() }));

  render(<SystemPage />);
  await screen.findByText("alice@example.com");
  const storageCallsBefore = calls.filter((url) => url.includes("/admin/storage")).length;

  fireEvent.change(screen.getByLabelText("筛选审计操作"), { target: { value: "user.status" } });
  await waitFor(() => expect(calls.some((url) => url.includes("action=user.status"))).toBe(true));
  expect(calls.filter((url) => url.includes("/admin/storage")).length).toBe(storageCallsBefore);

  fireEvent.click(screen.getByRole("button", { name: "重新扫描" }));
  await waitFor(() => expect(calls.some((url) => url.endsWith("/admin/storage?refresh=true"))).toBe(true));

  fireEvent.click(screen.getByRole("button", { name: "清理超期数据" }));
  await screen.findByRole("dialog");
  fireEvent.click(screen.getByRole("button", { name: "开始清理" }));
  await screen.findAllByText(/清理完成：清除模型事件 5 条/);

  fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));
  await waitFor(() => expect(calls.some((url) => url.includes("/admin/audit-logs/export"))).toBe(true));
});
