import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ModelsPage } from "./ModelsPage";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("旧目录也显示待确认和不适用，默认列表只包含已发布的可用模型", async () => {
  const profiles = [
    { model_name: "视觉模型", output_types: ["chat"], supported_purposes: ["chat", "vision"] },
    { model_name: "普通对话", output_types: ["chat"], supported_purposes: ["chat"] },
    { model_name: "画图模型", output_types: ["image"], supported_purposes: ["image"] }
  ].map((profile) => ({ ...profile, id: profile.model_name, enabled: true, connection_id: "provider" }));
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    profiles, connections: [{ id: "provider", name: "平台", enabled: true, model_protocol: "openai", api_key_configured: false }], purpose_defaults: {}
  }))));
  render(<ModelsPage />);
  await screen.findByText("图像理解待确认");
  screen.getByText("支持图像理解");
  screen.getByText("图像理解不适用");
  screen.getByText(/保存后会自动检测/);
  expect(within(screen.getByLabelText("图像理解", {exact: false})).getAllByRole("option").map((item) => item.textContent)).toEqual(["未设置", "视觉模型 · 平台"]);
});

test("支持模型测试、单价编辑与确认弹窗删除", async () => {
  const baseCatalog = {
    connections: [{ id: "c1", name: "OpenAI", model_base_url: "https://api.openai.com/v1", model_protocol: "openai", enabled: true, revision: 1, api_key_configured: true }],
    profiles: [{
      id: "p1", connection_id: "c1", model_name: "gpt-4.1", name: "gpt-4.1", enabled: true, revision: 2,
      supported_purposes: ["chat", "vision"], output_types: ["chat"], price_per_million_input: null, price_per_million_output: null,
    }],
    default_profile_id: null,
    purpose_defaults: { chat: null, image: null, vision: null },
    purpose_version: 1,
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/admin/model/catalog")) return Response.json(baseCatalog);
    if (url.includes("/admin/model/health")) return Response.json({ p1: { calls: 12, errors: 1, success_rate: 91.7, avg_latency_ms: 210, error_breakdown: [] } });
    if (url.endsWith("/admin/model/profiles/p1/test")) return Response.json({ ok: true, profile_id: "p1", model_name: "gpt-4.1", latency_ms: 95, error_code: "", message: "连接正常" });
    if (url.endsWith("/admin/model/profiles/p1") && init?.method === "PATCH") {
      return Response.json({ ...baseCatalog, profiles: [{ ...baseCatalog.profiles[0], price_per_million_input: 2.5, price_per_million_output: 10, revision: 3 }] });
    }
    if (url.includes("/admin/model/profiles/p1?expected_revision=")) {
      return Response.json({ ...baseCatalog, profiles: [] });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<ModelsPage />);
  await screen.findByText(/24h: 12 次调用/);

  fireEvent.click(screen.getByRole("button", { name: "测试" }));
  await screen.findByText("测试通过 95ms");

  fireEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/输入单价/), { target: { value: "2.5" } });
  fireEvent.change(within(dialog).getByLabelText(/输出单价/), { target: { value: "10" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await screen.findByText(/输入 \$2.5 \/ 输出 \$10/);

  fireEvent.click(screen.getByRole("button", { name: "删除" }));
  await screen.findByRole("alertdialog");
  fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
  await waitFor(() => expect(screen.getByText("还没有模型")).toBeTruthy());
});

test("支持常驻手动添加模型与批量发布", async () => {
  const catalog = {
    connections: [{ id: "c1", name: "中转站", model_base_url: "https://relay.example.test/v1", model_protocol: "openai", enabled: true, revision: 1, api_key_configured: true }],
    profiles: [],
    default_profile_id: null,
    purpose_defaults: { chat: null, image: null, vision: null },
    purpose_version: 1,
  };
  const withAdded = {
    ...catalog,
    profiles: [{ id: "p-manual", connection_id: "c1", model_name: "deepseek-r1", name: "deepseek-r1", enabled: false, revision: 1, supported_purposes: ["chat"], output_types: ["chat"] }],
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/admin/model/catalog")) return Response.json(catalog);
    if (url.endsWith("/admin/model/profiles") && init?.method === "POST") return Response.json(withAdded);
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<ModelsPage />);
  await screen.findByText("还没有模型");
  fireEvent.click(screen.getByRole("button", { name: "手动添加模型" }));
  fireEvent.change(screen.getByLabelText("手动模型 ID"), { target: { value: "deepseek-r1" } });
  fireEvent.click(screen.getByRole("button", { name: "添加" }));
  await screen.findByText("deepseek-r1");
});

test("编辑模型支持清空上下文上限与重置思考力度为默认", async () => {
  const baseCatalog = {
    connections: [{ id: "c1", name: "OpenAI", model_base_url: "https://api.openai.com/v1", model_protocol: "openai", enabled: true, revision: 1, api_key_configured: true }],
    profiles: [{
      id: "p1", connection_id: "c1", model_name: "gpt-5", name: "gpt-5", enabled: true, revision: 2,
      supported_purposes: ["chat"], output_types: ["chat"], context_limit: 128000, reasoning_effort: "high",
    }],
    default_profile_id: null,
    purpose_defaults: { chat: null, image: null, vision: null },
    purpose_version: 1,
  };
  let patchedBody: Record<string, unknown> | null = null;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/admin/model/catalog")) return Response.json(baseCatalog);
    if (url.includes("/admin/model/health")) return Response.json({});
    if (url.endsWith("/admin/model/profiles/p1") && init?.method === "PATCH") {
      patchedBody = JSON.parse(String(init.body));
      return Response.json({
        ...baseCatalog,
        profiles: [{ ...baseCatalog.profiles[0], context_limit: null, reasoning_effort: null, revision: 3 }],
      });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<ModelsPage />);
  fireEvent.click(await within(await screen.findByRole("table")).findByRole("button", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/上下文长度/), { target: { value: "" } });
  fireEvent.change(within(dialog).getByLabelText(/推理强度/), { target: { value: "" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

  await waitFor(() => expect(patchedBody).not.toBeNull());
  expect(patchedBody).toMatchObject({ context_limit: null, reasoning_effort: null });
});

test("已发布但未定价的媒体模型会标出，保存单价后消除", async () => {
  const catalog = {
    connections: [{ id: "c1", name: "视频服务", model_base_url: "https://video.example.test/v1", model_protocol: "openai", enabled: true, revision: 1, api_key_configured: true }],
    profiles: [{ id: "v1", connection_id: "c1", model_name: "sora-2", name: "sora-2", enabled: true, revision: 1, supported_purposes: ["video"], output_types: ["video"] }],
    default_profile_id: null, purpose_defaults: {}, purpose_version: 1,
  };
  let saved: unknown;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/admin/model/media-prices/v1")) {
      saved = JSON.parse(String(init?.body));
      return Response.json([{ profile_id: "v1", kind: "video", unit_price_usd: 0.1 }]);
    }
    if (url.endsWith("/admin/model/media-prices")) return Response.json([]);
    if (url.includes("/admin/model/health")) return Response.json({});
    return Response.json(catalog);
  }));
  render(<ModelsPage />);
  await screen.findByText("未定价，不计费用");

  fireEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/视频单价/), { target: { value: "0.1" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

  await screen.findByText("模型参数已保存");
  expect(saved).toEqual({ kind: "video", unit_price_usd: 0.1 });
  expect(screen.queryByText("未定价，不计费用")).toBeNull();
  screen.getByText(/\$0\.1 \/ 秒/);
});
