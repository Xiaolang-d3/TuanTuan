import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentCapabilities } from "../../types";
import { ExtensionPreviewProvider } from "./ExtensionPreviewContext";
import { SkillsCenterPage } from "./SkillsCenterPage";

const configured: AgentCapabilities = {
  configured: true, active_model_provider: "mock", active_model_name: "mock-chat", active_platform: "local",
  model_providers: [], platforms: [], tools: [],
};
const report = { id: "weekly", kind: "skill", name: "周报助手", source: "user", description: "整理周报", permissions: [], enabled: true, status: "installed", user_invocable: true };
const ppt = { ...report, id: "ppt-master", name: "PPT Master", source: "builtin", description: "制作演示文稿" };
const imagegen = { ...report, id: "imagegen", name: "生图与改图", source: "builtin", description: "生成新图、参考图生图或修改原图。" };

function setup({ live = true, capabilities = configured }: { live?: boolean; capabilities?: AgentCapabilities } = {}) {
  const onOpenSkill = vi.fn(async (_id: string) => {});
  const onOpenExtensions = vi.fn();
  const onOpenAgentSettings = vi.fn();
  const onOpenModelSettings = vi.fn();
  render(<ExtensionPreviewProvider apiBase={live ? "/service" : undefined} accessToken={live ? "test-token" : undefined}>
    <SkillsCenterPage conversationBusy={false} capabilities={capabilities} {...{ onOpenSkill, onOpenExtensions, onOpenAgentSettings, onOpenModelSettings }} />
  </ExtensionPreviewProvider>);
  return { onOpenSkill, onOpenExtensions, onOpenAgentSettings, onOpenModelSettings };
}

const inCard = async (name: string) => within(await screen.findByRole("article", { name }));
const skillAction = (card: ReturnType<typeof within>) => card.getByRole("button", { name: "在新对话中选择" });

function mockCatalog(extensions: unknown[], execution = { available: false, reason: "缺少隔离运行环境", adapter: "quick-ppt" }) {
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === "/service/extensions") return Response.json({ extensions, connections: [], execution });
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("reads only real capabilities and disables unavailable skills with their dependencies", async () => {
  mockCatalog([
    { ...report, permissions: ["declared-example"] }, ppt,
    { ...report, id: "disabled", name: "停用技能", enabled: false },
    { ...report, id: "model-only", name: "模型专用", user_invocable: false },
    { ...report, id: "missing", name: "缺失技能", status: "dependency_missing", unavailable_reason: "技能包不可读" },
    { ...report, id: "plugin", name: "未执行插件", kind: "plugin" },
    { ...report, id: "preview", name: "预览数据", source: "example" },
  ]);
  const actions = setup();
  fireEvent.click(screen.getByRole("button", { name: "智能体设置" }));
  expect(actions.onOpenAgentSettings).toHaveBeenCalledOnce();
  const weekly = await inCard("周报助手");
  expect(weekly.getByText("声明：declared-example。声明不等于授权。", { exact: false })).toBeInTheDocument();
  expect(skillAction(weekly)).toBeEnabled();
  const presentation = await inCard("PPT Master");
  expect(presentation.getByText("缺少隔离运行环境")).toBeInTheDocument();
  expect(skillAction(presentation)).toBeDisabled();
  for (const [name, reason] of [["停用技能", "已停用"], ["模型专用", "不可手动选择"], ["缺失技能", "技能包不可读"]]) {
    const card = await inCard(name);
    expect(card.getByText(reason)).toBeInTheDocument();
    expect(skillAction(card)).toBeDisabled();
    fireEvent.click(skillAction(card));
  }
  expect(screen.queryByRole("article", { name: /未执行插件|预览数据|视频/ })).not.toBeInTheDocument();
  expect(actions.onOpenSkill).not.toHaveBeenCalled();
  fireEvent.click(skillAction(weekly));
  expect(actions.onOpenSkill).toHaveBeenCalledWith("weekly");
});

it("uses the PPT runtime independently of the chat default and only hands off when opened", async () => {
  mockCatalog([report, ppt], { available: true, reason: "", adapter: "quick-ppt" });
  const actions = setup({ capabilities: { ...configured, configured: false, setup_message: "请设置文本模型" } });
  const weekly = await inCard("周报助手");
  expect(weekly.getByText("请设置文本模型")).toBeInTheDocument();
  expect(skillAction(weekly)).toBeDisabled();
  fireEvent.click(weekly.getByRole("button", { name: "管理对话模型" }));
  expect(actions.onOpenModelSettings).toHaveBeenCalledOnce();
  const presentation = await inCard("PPT Master");
  expect(presentation.getByText(/系统提取脱敏文本/)).toBeInTheDocument();
  expect(skillAction(presentation)).toBeEnabled();
  fireEvent.click(skillAction(presentation));
  expect(actions.onOpenSkill).toHaveBeenCalledWith("ppt-master");
});

it("lists a single image skill and preselects it without probing the image workspace", async () => {
  const fetch = mockCatalog([ppt, imagegen]);
  const { onOpenSkill } = setup();
  const image = await inCard("生图与改图");
  expect(screen.getAllByRole("article")).toHaveLength(2);
  expect(screen.queryByRole("article", { name: "图片生成" })).not.toBeInTheDocument();
  expect(onOpenSkill).not.toHaveBeenCalled();
  fireEvent.click(skillAction(image));
  expect(onOpenSkill).toHaveBeenCalledExactlyOnceWith("imagegen");
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method ?? "GET"])).toEqual([["/service/extensions", "GET"]]);
});

it("does not offer previews or request admission without an authenticated service", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  setup({ live: false });
  expect(screen.queryByRole("article")).not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});
