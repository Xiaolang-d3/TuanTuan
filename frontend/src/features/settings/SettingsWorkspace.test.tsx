import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsOverview, SettingsWorkspace } from "./SettingsWorkspace";
import { isLibraryReady } from "../home/home-metrics";
import type { SettingsPage } from "../../routing";

function renderOverview(
  overrides: Partial<Parameters<typeof SettingsOverview>[0]> = {}
) {
  const onOpen = overrides.onOpen ?? vi.fn();
  render(
    <SettingsOverview
      accountEmail="owner@example.com"
      onOpen={onOpen}
      {...overrides}
    />
  );
  return { onOpen };
}

describe("SettingsOverview", () => {
  afterEach(cleanup);

  it("opens the extension center", () => {
    const { onOpen } = renderOverview();
    fireEvent.click(screen.getByRole("button", { name: /扩展中心/ }));
    expect(onOpen).toHaveBeenCalledWith("extensions");
  });

  it("shows account security without duplicating the sidebar library entry", () => {
    const { onOpen } = renderOverview({ accountName: "小林" });

    expect(screen.getByText("账号与安全")).toBeInTheDocument();
    expect(screen.getByText("小林")).toBeInTheDocument();
    expect(screen.queryByText("owner@example.com")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /文件库管理/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /账号与安全/ }).querySelector(".lucide-shield-check")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "了解 团团" })).toHaveAttribute("href", "#/about");

    fireEvent.click(screen.getByRole("button", { name: /账号与安全/ }));
    expect(onOpen).toHaveBeenCalledWith("account");
  });

  it("opens the personalization page from its own entry", () => {
    const { onOpen } = renderOverview();
    fireEvent.click(screen.getByRole("button", { name: /^个性化/ }));
    expect(onOpen).toHaveBeenCalledWith("personalization");
  });

  it("opens a dedicated global appearance page without adding sidebar children", () => {
    const { onOpen } = renderOverview();
    fireEvent.click(screen.getByRole("button", { name: /外观/ }));
    expect(onOpen).toHaveBeenCalledWith("appearance");
    expect(screen.queryByText("浅色、深色或跟随系统")).not.toBeInTheDocument();
  });

  it("includes 模型设置 and opens the existing model page", () => {
    const { onOpen } = renderOverview({
      modelName: "gpt-5.5",
      apiKeyConfigured: true
    });

    expect(screen.getByText("模型设置")).toBeInTheDocument();
    expect(screen.getByText("gpt-5.5")).toBeInTheDocument();
    expect(screen.getByText("密钥已配置")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /模型设置/ }));
    expect(onOpen).toHaveBeenCalledWith("model");
  });

  it("keeps unconfigured model settings reachable and labels the missing configuration", () => {
    const { onOpen } = renderOverview({ modelName: " ", apiKeyConfigured: false });
    const modelEntry = screen.getByRole("button", { name: /模型设置/ });
    expect(modelEntry).toHaveTextContent("尚未设置模型");
    expect(modelEntry).toHaveTextContent("待配置密钥");
    expect(screen.queryByText("密钥已配置")).not.toBeInTheDocument();
    fireEvent.click(modelEntry);
    expect(onOpen).toHaveBeenCalledWith("model");
  });

  it("keeps the overview free of secondary descriptions", () => {
    renderOverview();
    expect(screen.queryByText("昵称、头像和密码")).not.toBeInTheDocument();
    expect(screen.queryByText("对话与分析共用此模型")).not.toBeInTheDocument();
    expect(screen.queryByText("填写模型名称、服务地址和 API Key")).not.toBeInTheDocument();
    expect(screen.queryByText("所有模块统一外观，立即生效")).not.toBeInTheDocument();
  });

});

describe("SettingsWorkspace", () => {
  afterEach(cleanup);

  it("uses the shared content container for every settings page", () => {
    const pages: SettingsPage[] = ["overview", "model", "agent", "account", "appearance"];
    const { container, rerender } = render(
      <SettingsWorkspace page={pages[0]} onBack={vi.fn()}>
        <div data-testid="settings-content" />
      </SettingsWorkspace>
    );

    for (const page of pages) {
      rerender(
        <SettingsWorkspace page={page} onBack={vi.fn()}>
          <div data-testid="settings-content" />
        </SettingsWorkspace>
      );

      const workspace = container.querySelector(".settings-workspace");
      expect(workspace).toHaveClass(`settings-${page}`);
      expect(screen.getByTestId("settings-content").parentElement).toBe(workspace);
    }
  });

  it("provides a return to settings from its subpages", () => {
    const onBack = vi.fn();
    render(
      <SettingsWorkspace page="account" onBack={onBack}>
        <div />
      </SettingsWorkspace>
    );

    expect(screen.getByRole("navigation", { name: "设置路径" })).toHaveTextContent("账号与安全");
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(onBack).toHaveBeenCalledOnce();
  });
});

describe("isLibraryReady", () => {
  it("uses the saved name and enabled sources", () => {
    expect(isLibraryReady("小林", 1)).toBe(true);
    expect(isLibraryReady("小林", 0)).toBe(false);
    expect(isLibraryReady("", 1)).toBe(false);
  });
});
