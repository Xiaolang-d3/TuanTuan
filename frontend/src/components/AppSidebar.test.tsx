import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider, THEME_STORAGE_KEY } from "../features/appearance/ThemeProvider";
import { AppSidebar } from "./AppSidebar";
import type { SettingsPage } from "../routing";
import type { ViewKey } from "../types";

function renderSidebar(
  identity?: ReactNode,
  collapsed = false,
  activeView: ViewKey = "chat",
  extras: { settingsPage?: SettingsPage; libraryOpen?: boolean } = {}
) {
  const props = {
    collapsed,
    activeView,
    onToggle: vi.fn(),
    onGoHome: vi.fn(),
    onPrefetchPage: vi.fn(),
    onSelectNav: vi.fn(),
    identity,
    ...extras
  };
  render(<ThemeProvider><AppSidebar {...props} /></ThemeProvider>);
  return props;
}

describe("AppSidebar", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
    document.documentElement.style.colorScheme = "";
  });

  it("toggles between light and dark and preserves the choice after a collapsed sidebar remount", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    renderSidebar();
    const light = screen.getByRole("button", { name: "当前浅色，点击切换到深色" });
    expect(light.closest(".sidebar-identity-slot")).toBeTruthy();
    fireEvent.click(light);
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    fireEvent.click(screen.getByRole("button", { name: "当前深色，点击切换到浅色" }));
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    cleanup();
    renderSidebar(undefined, true);
    const reset = screen.getByRole("button", { name: "当前浅色，点击切换到深色" });
    expect(reset).toHaveAttribute("title", "当前浅色，点击切换到深色");
  });

  it.each([390, 844, 1024])("tracks the keyboard viewport at %ipx, ignores pinch zoom and restores the shell", width => {
    const viewport = Object.assign(new EventTarget(), { height: 800, scale: 1, offsetTop: 0 });
    vi.stubGlobal("innerWidth", width);
    vi.stubGlobal("innerHeight", 800);
    vi.stubGlobal("visualViewport", viewport);
    renderSidebar();
    const root = document.documentElement;
    expect(root).not.toHaveAttribute("data-keyboard-open");
    viewport.height = 430;
    viewport.dispatchEvent(new Event("resize"));
    expect(root).toHaveAttribute("data-keyboard-open");
    expect(root.style.getPropertyValue("--keyboard-viewport")).toBe("430px");
    viewport.offsetTop = 24;
    viewport.dispatchEvent(new Event("scroll"));
    expect(root.style.getPropertyValue("--keyboard-top")).toBe("24px");
    viewport.scale = 2;
    viewport.dispatchEvent(new Event("resize"));
    expect(root).not.toHaveAttribute("data-keyboard-open");
    viewport.scale = 1;
    viewport.dispatchEvent(new Event("resize"));
    cleanup();
    expect(root.style.getPropertyValue("--keyboard-viewport")).toBe("");
    expect(root).not.toHaveAttribute("data-keyboard-open");
  });

  it("re-reads a stale keyboard offset and discounts window scroll", () => {
    vi.useFakeTimers();
    const viewport = Object.assign(new EventTarget(), { height: 800, scale: 1, offsetTop: 0 });
    vi.stubGlobal("innerHeight", 800);
    vi.stubGlobal("visualViewport", viewport);
    renderSidebar();
    const root = document.documentElement;
    viewport.height = 430;
    viewport.dispatchEvent(new Event("resize"));
    expect(root.style.getPropertyValue("--keyboard-top")).toBe("0px");
    viewport.offsetTop = 300;
    vi.advanceTimersByTime(800);
    expect(root.style.getPropertyValue("--keyboard-top")).toBe("300px");
    vi.stubGlobal("scrollY", 300);
    window.dispatchEvent(new Event("scroll"));
    expect(root.style.getPropertyValue("--keyboard-top")).toBe("0px");
    cleanup();
    vi.useRealTimers();
  });

  it("returns to home from the brand mark", () => {
    const props = renderSidebar();
    expect(screen.getByRole("img", { name: "TuanTuan" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "返回首页" }));
    expect(props.onGoHome).toHaveBeenCalledOnce();
  });

  it.each([false, true])("places an icon-only theme switch after the account control (collapsed=%s)", collapsed => {
    const account = vi.fn();
    renderSidebar(<button type="button" aria-label="账号菜单" onClick={account}>账户</button>, collapsed);
    const trigger = screen.getByRole("button", { name: "账号菜单" });
    const theme = screen.getByRole("button", { name: /^当前(浅色|深色)，点击切换到/ });
    expect(trigger.compareDocumentPosition(theme) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(theme.textContent).toBe("");
    expect(theme.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    fireEvent.click(theme);
    expect(account).not.toHaveBeenCalled();
  });

  it("identifies the controlled navigation and reports the expanded state", () => {
    renderSidebar();
    const toggle = screen.getByRole("button", { name: "收起侧边栏" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls", "app-primary-navigation");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toBe(
      screen.getByRole("navigation", { name: "主导航" })
    );
  });

  it("keeps home navigation separate from the named sidebar toggle", () => {
    const expanded = renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "收起侧边栏" }));
    expect(expanded.onToggle).toHaveBeenCalledOnce();
    cleanup();
    const collapsed = renderSidebar(undefined, true);
    const toggle = screen.getByRole("button", { name: "展开侧边栏" });
    const logo = toggle.querySelector("img");
    expect(logo).toHaveAttribute("src", "/tuantuan-mark.svg");
    expect(logo).toHaveAttribute("alt", "");
    expect(logo?.parentElement).toHaveAttribute("aria-hidden", "true");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toBe(
      screen.getByRole("navigation", { name: "主导航" })
    );
    fireEvent.click(toggle);
    expect(collapsed.onToggle).toHaveBeenCalledOnce();
    expect(collapsed.onGoHome).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "返回首页" }));
    expect(collapsed.onGoHome).toHaveBeenCalledOnce();
    expect(collapsed.onToggle).toHaveBeenCalledOnce();
  });

  it("keeps the shared identity slot without becoming a second app top bar", () => {
    renderSidebar(
      <button className="sidebar-identity" type="button" aria-label="账号菜单">
        <span className="sidebar-identity-avatar">O</span>
      </button>
    );
    expect(document.querySelector("header.app-topbar")).toBeNull();
    expect(screen.getByRole("button", { name: "账号菜单" }).closest(".sidebar-identity-slot")).toBeTruthy();
  });

  it("exposes the five product destinations", () => {
    renderSidebar();
    const desktopNav = screen.getByRole("navigation", { name: "主导航" });
    expect(within(desktopNav).getAllByRole("link").map((item) => item.getAttribute("aria-label"))).toEqual([
      "工作台", "对话", "我的作品", "技能中心"
    ]);
    expect(within(desktopNav.closest("aside")!.querySelector(".sidebar-identity-slot")!).getByRole("link", { name: "设置" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "资源库" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "知识库" })).not.toBeInTheDocument();
    expect(screen.queryByText("快速搜索…")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "机会中心" })).not.toBeInTheDocument();
  });

  it("opens each product destination from the sidebar", () => {
    const props = renderSidebar();
    const navigation = within(screen.getByRole("navigation", { name: "主导航" }));
    for (const name of ["工作台", "对话", "我的作品", "技能中心"]) {
      fireEvent.click(navigation.getByRole("link", { name }));
    }
    fireEvent.click(within(document.querySelector(".sidebar-identity-slot")!).getByRole("link", { name: "设置" }));
    for (const key of ["dashboard", "chat", "works", "skills", "settings"]) {
      expect(props.onSelectNav).toHaveBeenCalledWith(key);
    }
    expect(props.onSelectNav).toHaveBeenCalledTimes(5);
  });

  it("prefetches chat and settings", () => {
    const props = renderSidebar();
    const navigation = within(screen.getByRole("navigation", { name: "主导航" }));
    fireEvent.mouseEnter(navigation.getByRole("link", { name: "对话" }));
    fireEvent.mouseEnter(within(document.querySelector(".sidebar-identity-slot")!).getByRole("link", { name: "设置" }));
    fireEvent.focus(navigation.getByRole("link", { name: "我的作品" }));
    fireEvent.mouseEnter(navigation.getByRole("link", { name: "技能中心" }));
    expect(props.onPrefetchPage).toHaveBeenCalledWith("works");
    expect(props.onPrefetchPage).toHaveBeenCalledWith("skills");
    expect(props.onPrefetchPage).toHaveBeenCalledWith("chat");
    expect(props.onPrefetchPage).toHaveBeenCalledWith("settings");
  });

  it("shows the same destinations in mobile navigation", () => {
    const props = renderSidebar();
    const mobile = screen.getByRole("navigation", { name: "移动端主导航" });
    expect(within(mobile).getAllByRole("link").map((item) => item.getAttribute("aria-label"))).toEqual([
      "工作台", "对话", "我的作品", "技能中心", "设置"
    ]);
    expect(within(mobile).getByRole("link", { name: "对话" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(mobile).getByRole("link", { name: "技能中心" }));
    expect(props.onSelectNav).toHaveBeenCalledWith("skills");
  });

  it.each([
    ["dashboard", "工作台"], ["chat", "对话"], ["works", "我的作品"], ["skills", "技能中心"], ["settings", "设置"]
  ] as const)("highlights the %s destination", (view, label) => {
    renderSidebar(undefined, false, view);
    const selector = view === "settings" ? ".sidebar-identity-slot" : ".nav-desktop";
    const link = within(document.querySelector(selector)!).getByRole("link", { name: label });
    expect(link).toHaveAttribute("aria-current", "page");
  });

  it("does not highlight any primary sidebar item on the files view", () => {
    renderSidebar(undefined, false, "files");
    const navigation = within(screen.getByRole("navigation", { name: "主导航" }));
    expect(navigation.queryByRole("link", { current: "page" })).not.toBeInTheDocument();
    expect(navigation.queryByRole("link", { name: "知识库" })).not.toBeInTheDocument();
    expect(navigation.queryByRole("link", { name: "资源库" })).not.toBeInTheDocument();
  });

  it("renders each destination as a real link to its own address", () => {
    renderSidebar();
    const navigation = within(screen.getByRole("navigation", { name: "主导航" }));
    expect(navigation.getByRole("link", { name: "工作台" })).toHaveAttribute("href", "#/home");
    expect(navigation.getByRole("link", { name: "对话" })).toHaveAttribute("href", "#/chat");
    expect(navigation.getByRole("link", { name: "我的作品" })).toHaveAttribute("href", "#/works");
    expect(screen.queryByText("我的项目", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText("最近记录", { exact: true })).not.toBeInTheDocument();
    expect(navigation.getByRole("link", { name: "技能中心" })).toHaveAttribute("href", "#/skills");
    expect(within(document.querySelector(".sidebar-identity-slot")!).getByRole("link", { name: "设置" })).toHaveAttribute("href", "#/settings");
  });

  it("routes a plain click inside the app but leaves modified clicks to the browser", () => {
    const props = renderSidebar();
    const works = within(screen.getByRole("navigation", { name: "主导航" })).getByRole("link", { name: "我的作品" });
    fireEvent.click(works);
    expect(props.onSelectNav).toHaveBeenCalledTimes(1);
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      expect(fireEvent.click(works, modifier)).toBe(true);
    }
    expect(props.onSelectNav).toHaveBeenCalledTimes(1);
  });

  it("does not expose retired opportunity or analysis product entries", () => {
    renderSidebar(undefined, false, "dashboard");
    expect(screen.queryByRole("button", { name: "机会中心" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "分析" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "项目解析" })).not.toBeInTheDocument();
  });

  it("keeps the collapsed sidebar folded on hover or focus, shows item tooltips, and expands only via the toggle button", () => {
    const originalMatchMedia = window.matchMedia;
    vi.useFakeTimers();
    try {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: vi.fn(() => ({ matches: true } as MediaQueryList))
      });
      const props = renderSidebar(undefined, true, "dashboard");
      const aside = document.querySelector("aside.sidebar")!;
      const desktopNav = within(screen.getByRole("navigation", { name: "主导航" }));
      const toggle = screen.getByRole("button", { name: "展开侧边栏" });

      expect(aside).toHaveClass("collapsed");
      expect(aside).not.toHaveAttribute("data-floating");

      fireEvent.mouseEnter(screen.getByRole("navigation", { name: "主导航" }));
      fireEvent.mouseEnter(desktopNav.getByRole("link", { name: "对话" }));
      vi.advanceTimersByTime(500);

      expect(aside).toHaveClass("collapsed");
      expect(aside).not.toHaveAttribute("data-floating");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      for (const label of ["工作台", "对话", "我的作品", "技能中心", "设置"]) {
        expect(desktopNav.getByRole("link", { name: label })).toHaveAttribute("title", label);
      }

      const worksLink = desktopNav.getByRole("link", { name: "我的作品" });
      fireEvent.focus(worksLink);
      expect(aside).toHaveClass("collapsed");
      expect(aside).not.toHaveAttribute("data-floating");

      fireEvent.click(worksLink);
      expect(props.onSelectNav).toHaveBeenCalledWith("works");
      expect(props.onToggle).not.toHaveBeenCalled();
      expect(aside).toHaveClass("collapsed");

      fireEvent.click(toggle);
      expect(props.onToggle).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia
      });
      vi.useRealTimers();
    }
  });
});
