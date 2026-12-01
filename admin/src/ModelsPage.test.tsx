import { cleanup, render, screen, within } from "@testing-library/react";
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
