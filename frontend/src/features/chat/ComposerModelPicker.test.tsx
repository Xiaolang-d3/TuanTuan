import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerModelPicker } from "./ComposerModelPicker";
import type { ComposerModelSettings } from "./ComposerModelParameters";

const profiles = [
  { id: "p1", model_name: "gpt-5.5", connection_id: "service-a", connection_name: "主连接" },
  { id: "p2", model_name: "claude-x", connection_id: "service-a", connection_name: "主连接" }
];
function setup(overrides: Partial<Parameters<typeof ComposerModelPicker>[0]> = {}) {
  const props = {
    configured: true, currentModelName: "gpt-5.5", defaultModelName: "gpt-5.5", profiles, selectedProfileId: "p1",
    profileDisabled: false, serviceUnavailable: false, busy: false, canSelect: true,
    serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5", "claude-x"], busy: false, error: "" },
    onChange: vi.fn(), onOpenSettings: vi.fn(), ...overrides
  };
  const view = render(<ComposerModelPicker {...props} />);
  return { ...props, view };
}
const openMenu = () => fireEvent.click(screen.getByRole("button", { name: /切换模型/ }));
afterEach(cleanup);

describe("ComposerModelPicker", () => {
  it("uses saved executable purposes before guessing from the name", () => {
    setup({ profiles: [profiles[0], { ...profiles[1], supported_purposes: ["video"] }] });
    openMenu();
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "claude-x" })).not.toBeInTheDocument();
  });
  it("keeps cached models selectable when legacy metadata has no output types", () => {
    setup({ serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5"], entries: [{ id: "gpt-5.5", output_types: [], output_types_source: "unknown" }], source: "cache", busy: false, error: "" } });
    openMenu();
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toHaveAttribute("aria-selected", "true");
  });
  it("uses provider output metadata for opaque IDs and lists only conversation models", () => {
    setup({ additionalServiceModels: [{ connection_id: "gateway", connection_name: "Gateway", revision: 1, busy: false, error: "", models: ["vendor/paint-alias", "vendor/movie-alias"], entries: [
      { id: "vendor/paint-alias", output_types: ["image"], output_types_source: "provider" },
      { id: "vendor/movie-alias", output_types: ["video"], output_types_source: "provider" }
    ] }] });
    openMenu();
    expect(screen.queryByRole("option", { name: "vendor/paint-alias" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "vendor/movie-alias" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });
  it("edits the active model parameters without switching models and keeps field keyboard input local", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    const props = setup({ modelSettings: {
      profile: { id: "p1", connection_id: "c1", model_name: "gpt-5.5", enabled: true, revision: 3 },
      fetchJson: vi.fn().mockResolvedValue({ protocol: "responses", capabilities: { reasoning: { status: "supported" } }, max_output_tokens: { tokens: null } }) as unknown as ComposerModelSettings["fetchJson"],
      onSave
    } });
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: "思考设置" }));
    await screen.findByTitle(/思考越深入/);
    expect(screen.getByRole("listbox", { name: "选择模型" })).toBeInTheDocument();
    const effort = screen.getByRole("radio", { name: "深度" });
    effort.focus();
    fireEvent.keyDown(effort, { key: "ArrowDown" });
    expect(effort).toHaveFocus();
    fireEvent.click(effort);
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("p1", 3, { reasoning_effort: "high" }));
    expect(props.onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("dialog", { name: "模型与参数" }), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "模型与参数" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /切换模型，当前/ })).toHaveFocus();
  });

  it("loads service models on opening and selects an unsaved model on the same service", async () => {
    const props = setup({
      profiles: profiles.map(profile => ({ ...profile, connection_id: profile.id === "p1" ? "service-a" : "service-b" })),
      serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5", "grok-model", "claude-model"], busy: false, error: "" },
      onDiscover: vi.fn().mockResolvedValue(undefined), onServiceChange: vi.fn().mockResolvedValue(undefined)
    });
    openMenu();
    await waitFor(() => expect(props.onDiscover).toHaveBeenCalledOnce());
    expect(screen.getAllByRole("option", { name: "gpt-5.5" })).toHaveLength(1);
    expect(screen.getByRole("option", { name: "claude-model" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "grok-model" }));
    expect(props.onServiceChange).toHaveBeenCalledWith("grok-model", "service-a");
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("queries again when reopened without waiting for a manual refresh", () => {
    const props = setup({ onDiscover: vi.fn().mockResolvedValue(undefined) });
    openMenu();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    openMenu();
    expect(props.onDiscover).toHaveBeenCalledTimes(2);
  });

  it("keeps model names scoped to their connection when choosing an unsaved model", () => {
    const props = setup({ additionalServiceModels: [{ connection_id: "image-service", connection_name: "生图服务", revision: 2, models: ["gpt-5.5", "claude-x"], busy: false, error: "" }], onServiceChange: vi.fn().mockResolvedValue(undefined) });
    openMenu();
    const group = within(screen.getByRole("group", { name: "生图服务" }));
    expect(group.getByRole("option", { name: "gpt-5.5" })).toHaveAttribute("aria-selected", "false");
    fireEvent.click(group.getByRole("option", { name: "claude-x" }));
    expect(props.onServiceChange).toHaveBeenCalledWith("claude-x", "image-service");
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("allows switching to another service when the first service catalog fails", () => {
    const props = setup({ serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: [], busy: false, error: "聊天服务暂不可用" }, additionalServiceModels: [{ connection_id: "image-service", connection_name: "生图服务", revision: 2, models: ["claude-x"], busy: false, error: "" }], onServiceChange: vi.fn().mockResolvedValue(undefined) });
    openMenu();
    expect(screen.getByRole("alert")).toHaveTextContent("聊天服务暂不可用");
    fireEvent.click(screen.getByRole("option", { name: "claude-x" }));
    expect(props.onServiceChange).toHaveBeenCalledWith("claude-x", "image-service");
  });

  it("lists only conversation models from a mixed service", () => {
    setup({ serviceModels: { connection_id: "service-a", connection_name: "统一服务", revision: 1, models: ["gpt-5.5", "qwen3-vl", "gpt-image-1", "sora-2"], busy: false, error: "" } });
    openMenu();
    expect(screen.getByRole("option", { name: "qwen3-vl" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "gpt-image-1" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "sora-2" })).not.toBeInTheDocument();
  });

  it("shows only returned models without source badges or saved-only profiles", () => {
    const props = setup({
      profiles: [{ id: "legacy", model_name: "saved-only", connection_id: "service-a", connection_name: "主连接" }, { id: "p1", model_name: "gpt-5.5", connection_id: "service-a", connection_name: "主连接" }, { id: "p2", model_name: "gpt-5.5", connection_id: "service-b", connection_name: "备用连接" }],
      serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5", "fresh-model", "gpt-5.5"], busy: false, error: "" }
    });
    openMenu();
    expect(screen.getAllByRole("option").map(item => item.getAttribute("aria-label"))).toEqual(["gpt-5.5", "fresh-model"]);
    expect(screen.queryByText(/服务返回|已保存|上次返回/)).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "saved-only" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "gpt-5.5" }));
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("retains only service results during loading and failure without clearing selection", () => {
    const { view, ...props } = setup({
      profiles: [{ id: "p1", model_name: "gpt-5.5", connection_id: "service-a", connection_name: "主连接" }],
      serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5", "fresh-model"], busy: false, error: "" },
      onDiscover: vi.fn().mockResolvedValue(undefined)
    });
    openMenu();
    view.rerender(<ComposerModelPicker {...props} serviceModels={{ ...props.serviceModels!, busy: true }} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在更新模型列表");
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toHaveAttribute("aria-selected", "true");
    expect(props.onDiscover).toHaveBeenCalledOnce();
    view.rerender(<ComposerModelPicker {...props} serviceModels={{ ...props.serviceModels!, error: "服务暂时不可用" }} />);
    expect(screen.getByRole("alert")).toHaveTextContent("服务暂时不可用");
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(props.onDiscover).toHaveBeenLastCalledWith(true, "service-a");
  });

  it("shows persisted cache state while refreshing and retains options on failure", () => {
    const onDiscover = vi.fn().mockResolvedValue(undefined);
    const service = { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5", "fresh-model"], source: "cache" as const, discoveredAt: "2026-01-02T03:04:05Z", busy: false, error: "" };
    const { view, ...props } = setup({ serviceModels: service, onDiscover });
    openMenu();
    expect(onDiscover).toHaveBeenCalledOnce();
    expect(onDiscover).toHaveBeenCalledWith();
    fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
    expect(onDiscover).toHaveBeenLastCalledWith(true);
    view.rerender(<ComposerModelPicker {...props} serviceModels={{ ...service, busy: true }} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在更新模型列表");
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("option", { name: "fresh-model" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "刷新模型列表" })).toBeDisabled();
    view.rerender(<ComposerModelPicker {...props} serviceModels={{ ...service, error: "连接超时" }} />);
    expect(screen.getByRole("alert")).toHaveTextContent("更新失败，显示上次读取的模型。 连接超时");
    expect(screen.getByRole("option", { name: "fresh-model" })).toBeInTheDocument();
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("shows only supplied saved-only models before a directory is read and retains them on failure", () => {
    const onDiscover = vi.fn().mockResolvedValue(undefined);
    const service = { connection_id: "service-a", connection_name: "主连接", revision: 1, models: [], savedOnly: ["gpt-5.5"], busy: false, error: "" };
    const { view, ...props } = setup({ serviceModels: service, onDiscover });
    openMenu();
    const current = screen.getByRole("option", { name: "gpt-5.5" });
    expect(current).toHaveAttribute("aria-selected", "true");
    expect(current).toHaveAccessibleDescription("已保存");
    expect(screen.queryByRole("option", { name: "claude-x" })).not.toBeInTheDocument();
    expect(screen.queryByText(/当前选择服务未返回/)).not.toBeInTheDocument();
    view.rerender(<ComposerModelPicker {...props} serviceModels={{ ...service, busy: true }} />);
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("status")).toHaveTextContent("正在更新模型列表");
    view.rerender(<ComposerModelPicker {...props} serviceModels={{ ...service, error: "连接超时" }} />);
    expect(screen.getByRole("alert")).toHaveTextContent("读取失败，显示已保存模型。 连接超时");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onDiscover).toHaveBeenLastCalledWith(true, "service-a");
  });

  it("selects a supplied saved-only profile rather than creating a service model", () => {
    const onServiceChange = vi.fn().mockResolvedValue(undefined);
    const props = setup({
      serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: [], savedOnly: ["gpt-5.5", "claude-x"], busy: false, error: "" },
      onServiceChange
    });
    openMenu();
    expect(screen.getByRole("option", { name: "claude-x" })).toHaveAccessibleDescription("已保存");
    fireEvent.click(screen.getByRole("option", { name: "claude-x" }));
    expect(props.onChange).toHaveBeenCalledWith("p2");
    expect(onServiceChange).not.toHaveBeenCalled();
  });

  it("marks the current saved choice missing from a live catalog without duplicating returned names", () => {
    setup({ serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["claude-x"], savedOnly: ["gpt-5.5", "claude-x", "gpt-5.5"], source: "live", busy: false, error: "" } });
    openMenu();
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toHaveAccessibleDescription("已保存 · 当前选择服务未返回");
    expect(screen.getByRole("option", { name: "claude-x" })).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText("上次获取，可能不是最新")).not.toBeInTheDocument();
  });

  it("shows only the empty hint when a directory has not been read and nothing is saved", () => {
    setup({ serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: [], savedOnly: [], busy: false, error: "" } });
    openMenu();
    expect(screen.queryByText("尚未读取服务目录")).not.toBeInTheDocument();
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("keeps a saved current choice when a known catalog is empty", () => {
    setup({ serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: [], savedOnly: ["gpt-5.5"], source: "cache", busy: false, error: "" } });
    openMenu();
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toHaveAccessibleDescription("已保存 · 当前选择服务未返回");
    expect(screen.queryByText(/尚未读取服务目录|上次获取/)).not.toBeInTheDocument();
  });

  it("retries only the failing service while the footer refreshes all services", () => {
    const onDiscover = vi.fn().mockResolvedValue(undefined);
    setup({ onDiscover, additionalServiceModels: [
      { connection_id: "service-b", connection_name: "备用连接", revision: 1, models: ["b-model"], source: "cache", busy: false, error: "备用服务超时" },
      { connection_id: "service-c", connection_name: "第三连接", revision: 1, models: [], busy: true, error: "第三服务超时" }
    ] });
    openMenu();
    const failedService = within(screen.getByRole("group", { name: "备用连接" }));
    expect(failedService.getByRole("alert")).toHaveTextContent("备用服务超时");
    expect(failedService.getByRole("option", { name: "b-model" })).toBeEnabled();
    fireEvent.click(failedService.getByRole("button", { name: "重试" }));
    expect(onDiscover).toHaveBeenLastCalledWith(true, "service-b");
    expect(within(screen.getByRole("group", { name: "第三连接" })).getByRole("button", { name: "重试" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "刷新模型列表" })).toBeDisabled();
  });

  it("shows the active service in the trigger name and tooltip, including after switching", () => {
    const backup = { id: "backup", model_name: "gpt-5.5", connection_id: "service-b", connection_name: "备用连接" };
    const backupService = { connection_id: "service-b", connection_name: "备用连接", revision: 1, models: ["gpt-5.5"], busy: false, error: "" };
    const { view, ...props } = setup({ profiles: [...profiles, backup], additionalServiceModels: [backupService] });
    expect(screen.getByRole("button", { name: /切换模型，当前 gpt-5.5，服务 主连接/ })).toHaveAttribute("title", "当前模型：gpt-5.5；当前服务：主连接");
    view.rerender(<ComposerModelPicker {...props} currentModelName="gpt-5.5" selectedProfileId="backup" serviceModels={backupService} />);
    expect(screen.getByRole("button", { name: /切换模型，当前 gpt-5.5，服务 备用连接/ })).toHaveAttribute("title", "当前模型：gpt-5.5；当前服务：备用连接");
    view.rerender(<ComposerModelPicker {...props} currentModelName="fresh-model" selectedProfileId={null} serviceModels={backupService} />);
    expect(screen.getByRole("button", { name: /服务 备用连接/ })).toHaveAttribute("title", "当前模型：fresh-model；当前服务：备用连接");
  });

  it("does not invent a disabled model option during discovery or retry", () => {
    const onDiscover = vi.fn().mockResolvedValue(undefined);
    const service = { connection_id: "service-a", connection_name: "主连接", revision: 1, models: [], savedOnly: ["claude-x"], busy: false, error: "" };
    const { view, ...props } = setup({ currentModelName: "disabled-model", selectedProfileId: "disabled", profileDisabled: true, serviceModels: service, onDiscover });
    openMenu();
    expect(screen.queryByRole("option", { name: "disabled-model" })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "claude-x" })).toBeEnabled();
    view.rerender(<ComposerModelPicker {...props} serviceModels={{ ...service, busy: true }} />);
    view.rerender(<ComposerModelPicker {...props} serviceModels={{ ...service, error: "连接超时" }} />);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onDiscover).toHaveBeenLastCalledWith(true, "service-a");
    expect(screen.queryByRole("option", { name: "disabled-model" })).not.toBeInTheDocument();
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("marks the current unsaved service model as selected", () => {
    setup({ selectedProfileId: null, currentModelName: "fresh-model", serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["fresh-model"], busy: false, error: "" } });
    openMenu();
    expect(screen.getByRole("option", { name: "fresh-model" })).toHaveAttribute("aria-selected", "true");
  });

  it("marks a saved-only current model with no selected profile", () => {
    setup({ selectedProfileId: null, currentModelName: "gpt-5.5", serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: [], savedOnly: ["gpt-5.5"], source: "live", busy: false, error: "" } });
    openMenu();
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toHaveAccessibleDescription("已保存 · 当前选择服务未返回");
  });

  it("does not fall back to saved models after the first query fails and exposes a retry", () => {
    const props = setup({ serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: [], busy: false, error: "服务暂时不可用" }, onDiscover: vi.fn().mockResolvedValue(undefined) });
    openMenu();
    expect(screen.getByRole("alert")).toHaveTextContent("服务暂时不可用");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(props.onDiscover).toHaveBeenCalledWith(true, "service-a");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(props.onChange).not.toHaveBeenCalled();
  });
  it("reuses the saved profile when a returned model is selected", () => {
    const props = setup();
    openMenu();
    expect(screen.getByRole("listbox", { name: "选择模型" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /跟随默认/ })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "gpt-5.5" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("option", { name: "claude-x" }));
    expect(props.onChange).toHaveBeenCalledWith("p2");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("omits search and refresh controls while preserving keyboard model navigation", () => {
    setup();
    openMenu();
    expect(screen.queryByRole("textbox", { name: "搜索模型" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "刷新模型列表" })).not.toBeInTheDocument();
    const current = screen.getByRole("option", { name: "gpt-5.5" });
    const next = screen.getByRole("option", { name: "claude-x" });
    expect(current).toHaveFocus();
    fireEvent.keyDown(current, { key: "ArrowDown" });
    expect(next).toHaveFocus();
    fireEvent.keyDown(next, { key: "ArrowDown" });
    expect(current).toHaveFocus();
    fireEvent.keyDown(current, { key: "ArrowUp" });
    expect(next).toHaveFocus();
  });

  it("removes a model no longer returned even when its profile remains saved", () => {
    const { view, ...props } = setup();
    openMenu();
    view.rerender(<ComposerModelPicker {...props} serviceModels={{ ...props.serviceModels, models: ["claude-x"] }} />);
    expect(screen.queryByRole("option", { name: "gpt-5.5" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(1);
  });

  it("does not display saved profiles when there is no service catalog", () => {
    setup({ serviceModels: undefined });
    openMenu();
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText(/服务尚未返回可选模型/)).toBeInTheDocument();
  });

  it("closes on Escape and has no manage-models entry", () => {
    setup();
    openMenu();
    expect(screen.queryByRole("button", { name: "管理模型" })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("asks the user to configure a model when none is available", () => {
    const props = setup({ configured: false });
    expect(screen.queryByRole("button", { name: /切换模型/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "未配置模型，去设置" }));
    expect(props.onOpenSettings).toHaveBeenCalledOnce();
  });

  it("warns when the model service is unavailable but still allows switching", () => {
    setup({ serviceUnavailable: true });
    expect(screen.getByRole("status")).toHaveTextContent("服务不可用");
    openMenu();
    expect(screen.getByText("当前模型服务不可用，可以换一个模型或检查设置")).toBeInTheDocument();
  });

  it("warns about a disabled conversation model without adding it to the returned list", () => {
    setup({ profileDisabled: true, selectedProfileId: "gone", currentModelName: "old-model" });
    expect(screen.getByRole("status")).toHaveTextContent("已停用");
    openMenu();
    expect(screen.queryByRole("option", { name: /old-model/ })).not.toBeInTheDocument();
    expect(screen.getByText("当前模型已停用，请换一个模型")).toBeInTheDocument();
  });

  it("shows search only for a long list and scopes matching to the model and connection", () => {
    const props = setup({
      serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5", "claude-x", "qwen3-max", "deepseek-v3", "gemini-pro", "grok-model", "mistral-model"], busy: false, error: "" },
      additionalServiceModels: [{ connection_id: "service-b", connection_name: "备用连接", revision: 2, models: ["gpt-5.5", "gpt-image-1"], busy: false, error: "" }],
      onServiceChange: vi.fn().mockResolvedValue(undefined),
    });
    openMenu();
    const input = screen.getByRole("textbox", { name: "搜索模型" });
    expect(screen.getAllByRole("option")).toHaveLength(8);
    expect(screen.getByRole("option", { name: "claude-x" })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "备用连接 GPT" } });
    const option = screen.getByRole("option", { name: "gpt-5.5" });
    expect(option).toHaveAttribute("aria-selected", "false");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(option).toHaveFocus();
    fireEvent.click(option);
    expect(props.onServiceChange).toHaveBeenCalledWith("gpt-5.5", "service-b");
    expect(props.onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /切换模型，当前/ })).toHaveFocus();
    openMenu();
    expect(screen.getByRole("textbox", { name: "搜索模型" })).toHaveValue("");
  });

  it("keeps the search available for empty results and restores all models on clear", () => {
    setup({ serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5", "claude-x", "qwen3-max", "deepseek-v3", "gemini-pro", "grok-model", "mistral-model", "llama-model"], busy: false, error: "" } });
    openMenu();
    const input = screen.getByRole("textbox", { name: "搜索模型" });
    fireEvent.change(input, { target: { value: "不存在的模型" } });
    expect(screen.getByText("没有匹配的模型")).toBeInTheDocument();
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(screen.getAllByRole("option")).toHaveLength(8);
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog", { name: "模型与参数" })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "模型与参数" })).not.toBeInTheDocument();
  });

  it("supports Home and End without altering the selected model", () => {
    const props = setup();
    openMenu();
    const current = screen.getByRole("option", { name: "gpt-5.5" });
    const last = screen.getByRole("option", { name: "claude-x" });
    fireEvent.keyDown(current, { key: "End" });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Home" });
    expect(current).toHaveFocus();
    expect(current).toHaveAttribute("aria-selected", "true");
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("keeps model choices visible while expanding and collapsing direct reasoning choices", async () => {
    const fetchJson = vi.fn().mockResolvedValue({ protocol: "responses", capabilities: { reasoning: { status: "supported" } } });
    const props = setup({ modelSettings: {
      profile: { id: "p1", connection_id: "c1", model_name: "gpt-5.5", enabled: true, revision: 3, reasoning_effort: "medium" },
      fetchJson: fetchJson as unknown as ComposerModelSettings["fetchJson"],
      onSave: vi.fn().mockResolvedValue(true),
    } });
    openMenu();
    const toggle = screen.getByRole("button", { name: "思考设置" });
    expect(toggle).toHaveTextContent("标准");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(fetchJson).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("listbox", { name: "选择模型" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "标准" })).toBeChecked();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    await waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(1));
    fireEvent.click(toggle);
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "claude-x" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "claude-x" }));
    expect(props.onChange).toHaveBeenCalledWith("p2");
    expect(screen.queryByRole("dialog", { name: "模型与参数" })).not.toBeInTheDocument();
  });

  it("closes when focus returns to body after saving or a disabled control", () => {
    setup();
    openMenu();
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "模型与参数" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /切换模型，当前/ })).toHaveFocus();
  });

  it("places refresh alongside the compact footer without a redundant title", () => {
    const onDiscover = vi.fn().mockResolvedValue(undefined);
    setup({ onDiscover });
    openMenu();
    expect(screen.getByRole("dialog", { name: "模型与参数" }).querySelector(".model-menu-head")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "搜索模型" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
    expect(onDiscover).toHaveBeenLastCalledWith(true);
  });

  it("keeps failed reasoning changes available for retry and collapses after confirmed success", async () => {
    const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    setup({ modelSettings: {
      profile: { id: "p1", connection_id: "c1", model_name: "gpt-5.5", enabled: true, revision: 3 },
      fetchJson: vi.fn().mockResolvedValue({ protocol: "responses", capabilities: { reasoning: { status: "supported" } } }) as unknown as ComposerModelSettings["fetchJson"],
      onSave,
    } });
    openMenu();
    const toggle = screen.getByRole("button", { name: "思考设置" });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("radio", { name: "深度" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("未能保存");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("radio", { name: "深度" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "false"));
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.getByRole("listbox", { name: "选择模型" })).toBeInTheDocument();
  });

  it("shows confirmed alternative choices without repeating the current model", () => {
    const props = setup({
      serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5", "claude-x", "qwen3-max", "deepseek-v3", "gemini-pro", "grok-model", "mistral-model"], busy: false, error: "" },
      additionalServiceModels: [{ connection_id: "service-b", connection_name: "备用连接", revision: 1, models: ["gpt-5.5"], busy: false, error: "" }],
      recentModels: [{ connectionId: "service-b", modelName: "gpt-5.5" }, { connectionId: "deleted", modelName: "removed" }, { connectionId: "service-a", modelName: "claude-x" }],
      onServiceChange: vi.fn().mockResolvedValue(undefined),
    });
    openMenu();
    expect(screen.getAllByRole("option").map(item => item.getAttribute("aria-label"))).toEqual(["gpt-5.5，备用连接", "claude-x，主连接"]);
    expect(screen.queryByRole("textbox", { name: "搜索模型" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "刷新模型列表" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { selected: true })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /全部模型/ }));
    expect(screen.getAllByRole("option")).toHaveLength(8);
    expect(screen.getByRole("textbox", { name: "搜索模型" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "返回常用模型" }));
    fireEvent.click(screen.getByRole("option", { name: "gpt-5.5，备用连接" }));
    expect(props.onServiceChange).toHaveBeenCalledWith("gpt-5.5", "service-b");
    expect(screen.queryByRole("dialog", { name: "模型与参数" })).not.toBeInTheDocument();
  });

  it("does not hide the full catalog for a first-time user and searches beyond the DOM batch", () => {
    setup({ serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5", ...Array.from({ length: 150 }, (_, i) => `model-${i}`)], busy: false, error: "" } });
    openMenu();
    expect(screen.getAllByRole("option")).toHaveLength(60);
    expect(screen.queryByRole("button", { name: /全部模型/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /显示更多模型/ }));
    expect(screen.getAllByRole("option")).toHaveLength(120);
    fireEvent.change(screen.getByRole("textbox", { name: "搜索模型" }), { target: { value: "model-149" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option", { name: "model-149" })).toBeInTheDocument();
  });

  it("keeps the full model identity when the home trigger uses a compact namespace label", () => {
    setup({ currentModelName: "provider/long-model-name" });
    const trigger = screen.getByRole("button", { name: /切换模型，当前 provider\/long-model-name/ });
    expect(trigger).toHaveAttribute("title", expect.stringContaining("provider/long-model-name"));
    expect(trigger.querySelector(".model-pill-name-full")).toHaveTextContent("provider/long-model-name");
    expect(trigger.querySelector(".model-pill-name-compact")).toHaveTextContent("long-model-name");
    expect(trigger.querySelector(".model-pill-name-compact")).toHaveAttribute("aria-hidden", "true");
  });

  it("shows a recognizable mobile display label but preserves variant identity", () => {
    setup({ currentModelName: "anthropic/claude-sonnet-4.6-thinking" });
    const trigger = screen.getByRole("button", { name: /切换模型，当前 anthropic\/claude-sonnet-4.6-thinking/ });
    expect(trigger.querySelector(".model-pill-name-compact")).toHaveTextContent("Sonnet 4.6 thinking");
    expect(trigger).toHaveAttribute("title", expect.stringContaining("anthropic/claude-sonnet-4.6-thinking"));
  });

  it("uses a separate narrow effort view, preserving the shortcut list on return", async () => {
    const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    setup({
      serviceModels: { connection_id: "service-a", connection_name: "主连接", revision: 1, models: ["gpt-5.5", "claude-x", "deepseek-v3", "gemini-pro"], busy: false, error: "" },
      recentModels: [{ connectionId: "service-a", modelName: "claude-x" }, { connectionId: "service-a", modelName: "deepseek-v3" }],
      modelSettings: { profile: { id: "p1", connection_id: "service-a", model_name: "gpt-5.5", enabled: true, revision: 3 }, fetchJson: vi.fn().mockResolvedValue({ protocol: "responses", capabilities: { reasoning: { status: "supported" } } }) as unknown as ComposerModelSettings["fetchJson"], onSave },
    });
    openMenu();
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "思考设置" }));
    expect(screen.queryByRole("listbox", { name: "选择模型" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("radio")).toHaveLength(4);
    fireEvent.click(screen.getByRole("radio", { name: "深度" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("未能保存");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(onSave).toHaveBeenCalledTimes(2);
  });
});
