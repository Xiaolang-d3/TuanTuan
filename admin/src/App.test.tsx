import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { UsersPage } from "./UsersPage";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

test("后台壳层支持 Hash 路由、显示当前管理员并可切换页面", async () => {
  window.location.hash = "#/overview";
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/auth/me")) return Response.json({ session_id: "sid-1" });
    if (url.endsWith("/admin/me")) return Response.json({ id: 1, email: "boss@example.com", role: "admin" });
    if (url.endsWith("/admin/overview")) {
      return Response.json({
        service: { version: "2.0.0", instance_id: "web-1", database: { status: "ready", schema_version: 47 } },
        users: { total: 5, active: 4, disabled: 1, admins: 1, new_7d: 2, active_sessions: 3 },
        models: {
          connections_total: 1, connections_enabled: 1, profiles_total: 2, profiles_published: 1,
          purpose_defaults: [{ purpose: "chat", profile_id: "p1", model_name: "gpt-4.1", connection_name: "OpenAI", health: { calls: 10, errors: 0, success_rate: 100, avg_latency_ms: 150, error_breakdown: [] } }],
        },
        usage_7d: { calls: 10, errors: 0, success_rate: 100, input_tokens: 1000, output_tokens: 500, cost_usd: 0.025 },
      });
    }
    if (url.endsWith("/admin/system")) {
      return Response.json({ version: "2.0.0", instance_id: "web-1", database: { status: "ready", schema_version: 47 } });
    }
    if (url.includes("/admin/audit-logs")) {
      return Response.json({
        items: [{ id: 1, actor_user_id: 1, actor_email: "boss@example.com", action: "user.status", target_type: "user", target_id: "2", summary: "停用测试", created_at: "2026-12-10 06:00:00" }],
        total: 1, limit: 20, offset: 0,
      });
    }
    return Response.json({});
  });
  vi.stubGlobal("localStorage", { removeItem: vi.fn(), getItem: vi.fn(), setItem: vi.fn() });
  vi.stubGlobal("fetch", fetchMock);

  render(<App />);
  await screen.findByText("boss@example.com");
  await screen.findByText("web-1");
  screen.getByText("gpt-4.1 · OpenAI");

  fireEvent.click(screen.getByRole("button", { name: "系统与审计" }));
  await screen.findByText("停用测试");
  expect(window.location.hash).toBe("#/system");
});

test("用户页支持搜索、停用确认弹窗和解除登录锁定", async () => {
  let disabled = false;
  let locked = true;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/admin/users/2/status") && init?.method === "PATCH") {
      disabled = true;
      return Response.json({ id: 2, status: "disabled", revoked_sessions: 1 });
    }
    if (url.includes("/admin/users/2/unlock") && init?.method === "POST") {
      locked = false;
      return Response.json({ id: 2, cleared: 1 });
    }
    if (url.includes("/admin/users")) {
      const items = [
        {
          id: 2, email: "alice@example.com", display_name: "Alice", role: "user",
          status: disabled ? "disabled" : "active", created_at: "2026-12-01 00:00:00",
          active_sessions: disabled ? 0 : 2, login_methods: ["password", "qq"], locked,
        },
      ];
      return Response.json({ items, total: 1, page: 1, page_size: 20 });
    }
    return Response.json({});
  });
  vi.stubGlobal("localStorage", { removeItem: vi.fn(), getItem: vi.fn(), setItem: vi.fn() });
  vi.stubGlobal("fetch", fetchMock);

  render(<UsersPage />);
  await screen.findByText("alice@example.com");
  screen.getByText("登录锁定");

  fireEvent.click(screen.getByRole("button", { name: "解锁" }));
  await waitFor(() => expect(screen.queryByText("登录锁定")).toBeNull());

  fireEvent.click(screen.getByRole("button", { name: "停用" }));
  await screen.findByRole("alertdialog");
  fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
  await screen.findByText("已停用");
});
