import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "../appearance/ThemeProvider";
import { ImageGenerationProgress } from "../chat/ImageGenerationProgress";
import type { WebSearchSettings } from "../chat/types";
import { IMAGE_PROGRESS_STYLE_KEY } from "../personalization/imageProgressStyle";
import { GeneralSettings, type KernelChoice } from "./GeneralSettings";

const tuantuan: KernelChoice = { id: "tuantuan", name: "团团内核", available: true, reason: "" };
const dsh: KernelChoice = { id: "dsh", name: "DeepSeek Harness", available: true, reason: "" };
const searchCapabilities = { enabled: true, provider: "tavily", supports_time_range: true, supports_include_domains: true, supports_technical_preference: true };

function renderGeneral(overrides: { webSearch?: Partial<WebSearchSettings>; kernel?: Partial<Parameters<typeof GeneralSettings>[0]["kernel"]>; memoryEnabled?: boolean } = {}) {
  const webSearch = { enabled: false, onChange: vi.fn(), ...overrides.webSearch };
  const kernel = { choices: [tuantuan, dsh], value: "tuantuan" as const, ready: true, busy: false, onChange: vi.fn(), ...overrides.kernel };
  render(
    <ThemeProvider>
      <GeneralSettings webSearch={webSearch} kernel={kernel} modelName="gpt-5.5" apiKeyConfigured memoryEnabled={overrides.memoryEnabled} />
      <ImageGenerationProgress />
    </ThemeProvider>
  );
  return { webSearch, kernel };
}

describe("GeneralSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(cleanup);

  it("groups everyday settings and links to the sections that own model and memory", () => {
    renderGeneral({ memoryEnabled: false });
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["外观", "对话", "快捷入口"]);
    expect(screen.getByRole("link", { name: /默认模型 gpt-5.5 · 密钥已配置/ })).toHaveAttribute("href", "#/settings/model");
    expect(screen.getByRole("link", { name: /跨会话记忆 已关闭/ })).toHaveAttribute("href", "#/settings/memory");
    // 记忆开关只在记忆分区修改，通用里不提供开关。
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("saves the image animation on this device and the chat animation follows it", () => {
    renderGeneral();
    expect(screen.getByLabelText("图片生成动画")).toHaveValue("waterfall");
    fireEvent.change(screen.getByLabelText("图片生成动画"), { target: { value: "scan" } });
    expect(localStorage.getItem(IMAGE_PROGRESS_STYLE_KEY)).toBe("scan");
    expect(screen.getByRole("status", { name: "正在生成图片" })).toHaveClass("is-scan");
  });

  it("changes the default kernel and explains the fallback when the saved one is unavailable", () => {
    const { kernel } = renderGeneral();
    fireEvent.change(screen.getByRole("combobox", { name: "新对话默认内核" }), { target: { value: "dsh" } });
    expect(kernel.onChange).toHaveBeenCalledWith("dsh");
    cleanup();

    renderGeneral({ kernel: { value: "dsh", choices: [tuantuan, { ...dsh, available: false, reason: "需要先启用 DeepSeek 模型" }] } });
    expect(screen.getByText(/新对话会先使用团团内核/)).toHaveAttribute("role", "status");
  });

  it("does not offer a saved kernel missing from the catalog and waits for saved settings", () => {
    renderGeneral({ kernel: { value: "dsh", choices: [tuantuan], ready: false } });
    const select = screen.getByRole("combobox", { name: "新对话默认内核" });
    expect(select).toHaveValue("tuantuan");
    expect(select).toBeDisabled();
    expect(within(select).getAllByRole("option")).toHaveLength(1);
  });

  it("switches the home web search mode in place and keeps the existing conditions", () => {
    const options = { version: 1 as const, enabled: true, strategy: "auto" as const, topic: "auto" as const, source_preference: "technical" as const, include_domains: ["example.org"] };
    const { webSearch } = renderGeneral({ webSearch: { enabled: true, options, capabilities: searchCapabilities } });
    const mode = screen.getByRole("radiogroup", { name: "联网搜索" });
    expect(within(mode).getByRole("radio", { name: "智能" })).toBeChecked();
    fireEvent.click(within(mode).getByRole("radio", { name: "强制" }));
    expect(webSearch.onChange).toHaveBeenCalledWith({ ...options, enabled: true, strategy: "required" });
    fireEvent.click(within(mode).getByRole("radio", { name: "关闭" }));
    expect(webSearch.onChange).toHaveBeenLastCalledWith({ ...options, enabled: false, strategy: "auto" });
  });

  it("edits detailed web search conditions for new conversations only", () => {
    const { webSearch } = renderGeneral({ webSearch: { capabilities: searchCapabilities } });
    fireEvent.click(screen.getByRole("button", { name: "联网设置" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.queryByText("当前对话")).not.toBeInTheDocument();
    fireEvent.click(dialog.getByLabelText("强制"));
    fireEvent.click(dialog.getByLabelText("近一周"));
    fireEvent.click(dialog.getByLabelText("优先技术资料"));
    fireEvent.change(dialog.getByLabelText("指定网站"), { target: { value: "Example.org，example.org docs.example.net" } });
    fireEvent.click(dialog.getByText("应用"));
    expect(webSearch.onChange).toHaveBeenCalledWith({ version: 1, enabled: true, strategy: "required", topic: "auto", source_preference: "technical", time_range: "week", include_domains: ["example.org", "docs.example.net"] });
  });

  it("shows web search as read-only while the service is disabled", () => {
    const { webSearch } = renderGeneral();
    const mode = screen.getByRole("radiogroup", { name: "联网搜索" });
    expect(within(mode).getByRole("radio", { name: "强制" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "联网设置" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("联网搜索服务未启用");
    expect(screen.getByText("应用")).toBeDisabled();
    fireEvent.click(screen.getByText("取消"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(webSearch.onChange).not.toHaveBeenCalled();
  });
});
