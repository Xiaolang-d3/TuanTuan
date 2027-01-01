import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsWorkspace } from "./SettingsWorkspace";
import type { SettingsPage } from "../../routing";

describe("SettingsWorkspace", () => {
  afterEach(cleanup);

  it("renders one page title and both section navigations with the current section marked", () => {
    render(<SettingsWorkspace page="memory"><div data-testid="settings-content" /></SettingsWorkspace>);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("记忆");
    // 宽屏的左侧导航和窄屏的横向标签内容一致，由 CSS 按容器宽度切换显示。
    const navigations = screen.getAllByRole("navigation", { name: "设置分区" });
    expect(navigations).toHaveLength(2);
    for (const navigation of navigations) {
      const links = within(navigation).getAllByRole("link");
      expect(links.map((link) => link.textContent)).toEqual(["通用", "模型", "运行记录", "扩展", "消息渠道", "记忆", "账号与安全"]);
      expect(within(navigation).getByRole("link", { name: "记忆" })).toHaveAttribute("aria-current", "page");
      expect(within(navigation).getByRole("link", { name: "通用" })).toHaveAttribute("href", "#/settings");
      expect(within(navigation).getByRole("link", { name: "运行记录" })).toHaveAttribute("href", "#/settings/runs");
    }
    expect(screen.getByTestId("settings-content").parentElement).toHaveClass("settings-main");
  });

  it.each<SettingsPage>(["general", "model", "runs", "extensions", "channels", "memory", "account"])("marks only %s as current", (page) => {
    render(<SettingsWorkspace page={page}><div /></SettingsWorkspace>);
    expect(document.querySelector(".settings-workspace")).toHaveClass(`settings-${page}`);
    const [navigation] = screen.getAllByRole("navigation", { name: "设置分区" });
    expect(within(navigation).getAllByRole("link", { current: "page" })).toHaveLength(1);
  });
});
