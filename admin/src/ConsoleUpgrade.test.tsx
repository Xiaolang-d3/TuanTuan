import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ModelsPage } from "./ModelsPage";
import { UsersPage } from "./UsersPage";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const user = (id: number, email: string, extra = {}) => ({
  id, email, display_name: "", role: "user", status: "active", created_at: "2026-12-01 00:00:00",
  last_active_at: 1798000000, active_sessions: 1, login_methods: ["password"], locked: false, ...extra,
});

test("用户详情抽屉展示配额与会话，并可单独下线会话", async () => {
  let sessions = [
    { id: "aaaaaaaaaaaaaaaa", current: false, created_at: 1798000000, last_used_at: 1798000000, expires_at: 1798086400, user_agent: "Chrome · Windows", ip_hint: "1.2.*", persistent: true },
    { id: "bbbbbbbbbbbbbbbb", current: false, created_at: 1798000000, last_used_at: 1798000000, expires_at: 1798086400, user_agent: "Safari · iOS", ip_hint: "3.4.*", persistent: false },
  ];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/admin/users/2/sessions/aaaaaaaaaaaaaaaa") && init?.method === "DELETE") {
      sessions = sessions.slice(1);
      return Response.json({ ok: true });
    }
    if (url.endsWith("/admin/users/2")) {
      return Response.json({
        ...user(2, "alice@example.com"), sessions, storage: null,
        usage: { start_date: "2026-11-30", end_date: "2026-12-29", today: { calls: 8, tokens: 1200, call_limit: 10, token_limit: null, images: 3, videos: 1, image_limit: 5, video_limit: null }, rows: [{ model_name: "gpt-4.1", calls: 30, errors: 1, input_tokens: 900, output_tokens: 300, cost_usd: 0.12 }] },
      });
    }
    if (url.includes("/admin/users")) return Response.json({ items: [user(2, "alice@example.com")], total: 1, page: 1, page_size: 20 });
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<UsersPage />);
  fireEvent.click(await screen.findByRole("button", { name: "alice@example.com" }));
  const drawer = await screen.findByRole("dialog");
  await within(drawer).findByText("Chrome · Windows");
  within(drawer).getByText("8 / 10");
  within(drawer).getByText("1,200 / 不限");
  within(drawer).getByText("3 / 5");
  within(drawer).getByText("1 / 不限");
  within(drawer).getByText("0.1200");

  fireEvent.click(within(drawer).getAllByRole("button", { name: "下线" })[0]);
  await waitFor(() => expect(within(drawer).queryByText("Chrome · Windows")).toBeNull());
  within(drawer).getByText("Safari · iOS");

  // 原先行内的“看用量”移到抽屉中，跳转到用量页并带上邮箱筛选。
  fireEvent.click(within(drawer).getByRole("button", { name: "查看完整用量" }));
  expect(window.location.hash).toBe("#/usage?q=alice%40example.com");
  window.location.hash = "";
});

test("用户批量停用逐个执行并汇总失败项，排序与锁定筛选传给后端", async () => {
  const urls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/admin/users/1/status")) return Response.json({ detail: "至少保留一名活跃管理员" }, { status: 409 });
    if (url.includes("/admin/users/2/status")) return Response.json({ id: 2, status: "disabled", revoked_sessions: 1 });
    if (url.includes("/admin/users") && !init?.method) {
      return Response.json({ items: [user(1, "boss@example.com", { role: "admin" }), user(2, "alice@example.com")], total: 2, page: 1, page_size: 20 });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<UsersPage />);
  await screen.findByRole("button", { name: "alice@example.com" });
  fireEvent.change(screen.getByLabelText("排序方式"), { target: { value: "last_active" } });
  await waitFor(() => expect(urls.some((url) => url.includes("sort=last_active"))).toBe(true));
  fireEvent.click(screen.getByLabelText("仅登录锁定"));
  await waitFor(() => expect(urls.some((url) => url.includes("locked=true"))).toBe(true));

  fireEvent.click(await screen.findByLabelText("全选当前页用户"));
  fireEvent.click(screen.getByRole("button", { name: "批量停用" }));
  const confirm = await screen.findByRole("alertdialog");
  // 打开时默认聚焦“取消”，避免误按回车执行危险操作。
  await waitFor(() => expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "取消" })));
  fireEvent.click(within(confirm).getByRole("button", { name: "确认执行" }));
  // 错误 Toast 常驻不自动消失，且页面上只显示一份。
  expect(await screen.findAllByText(/1 位未处理：boss@example.com：至少保留一名活跃管理员/)).toHaveLength(1);
  expect(urls.filter((url) => url.includes("/status")).length).toBe(2);
});

const catalog = {
  connections: [
    { id: "c1", name: "OpenAI", model_base_url: "https://api.openai.com/v1", model_protocol: "openai", enabled: true, revision: 1, api_key_configured: true },
    { id: "c2", name: "火山方舟", model_base_url: "https://ark.example/v3", model_protocol: "openai", enabled: true, revision: 1, api_key_configured: true },
  ],
  profiles: [
    { id: "p1", connection_id: "c1", model_name: "gpt-4.1", name: "gpt-4.1", enabled: true, revision: 1, supported_purposes: ["chat"], output_types: ["chat"], parameters: { temperature: 0.7 } },
    { id: "p2", connection_id: "c2", model_name: "seedance-pro", name: "seedance-pro", enabled: false, revision: 1, supported_purposes: ["video"], output_types: ["video"] },
  ],
  default_profile_id: null,
  purpose_defaults: { chat: null, image: null, vision: null, video: null },
  purpose_version: 1,
};

test("全部模型视图跨供应商筛选并批量测试，视频生成可设为平台默认", async () => {
  const tested: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const match = url.match(/\/admin\/model\/profiles\/(p\d)\/test$/);
    if (match) {
      tested.push(match[1]);
      return Response.json({ ok: match[1] === "p1", profile_id: match[1], model_name: match[1], latency_ms: 80, error_code: "", message: match[1] === "p1" ? "连接正常" : "鉴权失败" });
    }
    if (url.endsWith("/admin/model/catalog")) return Response.json(catalog);
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<ModelsPage />);
  const videoSelect = await screen.findByLabelText("视频生成");
  expect(within(videoSelect).getAllByRole("option").map((item) => item.textContent)).toEqual(["暂无可选：先发布模型"]);

  fireEvent.click(screen.getByRole("tab", { name: "全部模型" }));
  await screen.findByText("seedance-pro");
  fireEvent.change(screen.getByLabelText("筛选发布状态"), { target: { value: "draft" } });
  expect(screen.queryByText("gpt-4.1")).toBeNull();
  fireEvent.change(screen.getByLabelText("筛选发布状态"), { target: { value: "" } });

  fireEvent.click(screen.getByLabelText("全选当前结果"));
  fireEvent.click(screen.getByRole("button", { name: "测试所选" }));
  await screen.findAllByText("已测试 2 个模型：1 个通过，1 个失败");
  expect(tested).toEqual(["p1", "p2"]);
  screen.getByText("测试失败：鉴权失败");
});

test("编辑模型可设置温度与最大输出，并保留视频参数", async () => {
  let patched: Record<string, unknown> | null = null;
  const withVideo = { ...catalog, profiles: [{ ...catalog.profiles[0], parameters: { temperature: 0.7, video: { duration: 5 } } }] };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/admin/model/catalog")) return Response.json(withVideo);
    if (url.endsWith("/admin/model/profiles/p1") && init?.method === "PATCH") {
      patched = JSON.parse(String(init.body));
      return Response.json(withVideo);
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<ModelsPage />);
  fireEvent.click(await within(await screen.findByRole("table")).findByRole("button", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog");
  expect((within(dialog).getByLabelText(/温度/) as HTMLInputElement).value).toBe("0.7");
  fireEvent.change(within(dialog).getByLabelText(/温度/), { target: { value: "" } });
  fireEvent.change(within(dialog).getByLabelText(/最大输出 Token/), { target: { value: "4096" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(patched).not.toBeNull());
  expect(patched).toMatchObject({ parameters: { video: { duration: 5 }, max_output_tokens: 4096 } });
  expect((patched as unknown as { parameters: Record<string, unknown> }).parameters).not.toHaveProperty("temperature");
});
