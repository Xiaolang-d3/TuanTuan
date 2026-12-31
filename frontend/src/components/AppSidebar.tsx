import { BrandWordmark } from "./BrandWordmark";
import {
  BookOpen,
  GalleryThumbnails,
  MessageCircle,
  PanelLeft,
  LayoutDashboard,
  Settings
} from "lucide-react";
import { memo, type MouseEvent, type ReactNode, useEffect, useLayoutEffect, useState, useRef } from "react";
import { readStorageItem, writeStorageItem } from "../storage";
import { sidebarHighlightForView, type SidebarHighlight } from "../constants";
import type { ViewKey } from "../types";
import { appRouteHash, type SettingsPage } from "../routing";
import { ThemeToggleButton } from "./ThemeToggleButton";
import { WeixinBotEntry } from './WeixinBotEntry';
import type { WeixinBotState } from '../features/chat/useWeixinBot';

/** 主导航项的键值定义，保持简洁的一级导航结构。 */
export type ProductNavKey = "dashboard" | "chat" | "works" | "skills" | "settings";

type PrefetchPage = ProductNavKey | "library";

type SidebarItem = {
  key: ProductNavKey;
  label: string;
  mobileLabel?: string;
  icon: ReactNode;
  href: string;
  active: boolean;
  /** "page" only when this item is exactly the page on screen; "true" when the user is somewhere inside its section. */
  current?: "page" | "true";
  prefetch?: PrefetchPage;
  onClick: () => void;
};

type AppSidebarProps = {
  widthKey?: string;
  collapsed: boolean;
  activeView: ViewKey;
  onToggle: () => void;
  onGoHome: () => void;
  onPrefetchPage: (page: PrefetchPage) => void;
  settingsPage?: SettingsPage;
  onSelectNav: (key: ProductNavKey) => void;
  identity?: ReactNode;
  weixinBot?: WeixinBotState | null;
  weixinActive?: boolean;
  onOpenWeixin?: () => void;
};

/** 主导航按账号记住桌面宽度，收起态仅通过切换按钮展开。 */
export const AppSidebar = memo(function AppSidebar({
  widthKey,
  collapsed,
  activeView,
  onToggle,
  onGoHome,
  onPrefetchPage,
  settingsPage,
  onSelectNav,
  identity,
  weixinBot,
  weixinActive = false,
  onOpenWeixin
}: AppSidebarProps) {
  const highlighted = sidebarHighlightForView(activeView, { settingsPage });
  const isActive = (key: SidebarHighlight) => highlighted === key;
  const mobileNavRef = useRef<HTMLElement | null>(null);

  // On a narrow phone the tab strip scrolls inside its own column, so the tab for
  // the current page can sit outside the visible part. Bring it into view.
  useEffect(() => {
    const current = mobileNavRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [highlighted, weixinActive]);

  // 软键盘会缩小可视视口，但固定定位仍相对布局视口。缩放页面时保留浏览器原生行为。
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const timers: number[] = [];
    const clearKeyboard = () => {
      root.removeAttribute("data-keyboard-open");
      root.style.removeProperty("--keyboard-top");
      root.style.removeProperty("--keyboard-viewport");
    };
    const syncKeyboard = () => {
      if (viewport.scale !== 1 || window.innerHeight - viewport.height < 100) {
        clearKeyboard();
        return;
      }
      root.setAttribute("data-keyboard-open", "");
      // iOS 会同时滚动窗口并把滚动量计入 offsetTop，固定定位只需补上窗口未覆盖的平移量。
      root.style.setProperty("--keyboard-top", `${Math.max(0, viewport.offsetTop - Math.max(0, window.scrollY))}px`);
      root.style.setProperty("--keyboard-viewport", `${viewport.height}px`);
    };
    // WebKit 在键盘动画期间可能返回旧的 offsetTop 且之后不再触发事件，事件后补读几次直到动画结束。
    const scheduleSync = () => {
      syncKeyboard();
      timers.forEach(window.clearTimeout);
      timers.splice(0, timers.length, ...[50, 150, 300, 500, 800].map((delay) => window.setTimeout(syncKeyboard, delay)));
    };
    syncKeyboard();
    viewport.addEventListener("resize", scheduleSync);
    viewport.addEventListener("scroll", scheduleSync);
    window.addEventListener("resize", scheduleSync);
    window.addEventListener("scroll", scheduleSync);
    document.addEventListener("focusin", scheduleSync);
    document.addEventListener("focusout", scheduleSync);
    return () => {
      viewport.removeEventListener("resize", scheduleSync);
      viewport.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("scroll", scheduleSync);
      document.removeEventListener("focusin", scheduleSync);
      document.removeEventListener("focusout", scheduleSync);
      timers.forEach(window.clearTimeout);
      clearKeyboard();
    };
  }, []);

  const rail = useRef<HTMLElement>(null);
  const dragOffset = useRef(0);
  const [width, setWidth] = useState(176);

  useLayoutEffect(() => {
    if (!widthKey) return;
    const saved = Number(readStorageItem(widthKey));
    const initial = saved >= 176 && saved <= 320 ? saved : 176;
    setWidth(initial);
    const shell = rail.current!.parentElement!;
    shell.style.setProperty("--sidebar-width", initial + "px");
    return () => { shell.style.removeProperty("--sidebar-width"); };
  }, [widthKey]);

  // 拖动期间仅更新尺寸变量，结束后再保存，避免整个工作区随指针重渲染。
  function resize(next: number, commit: boolean) {
    const value = Math.round(Math.max(176, Math.min(320, next)));
    rail.current!.parentElement!.style.setProperty("--sidebar-width", value + "px");
    if (!commit) return;
    setWidth(value);
    if (widthKey) writeStorageItem(widthKey, String(value));
  }

  useLayoutEffect(() => {
    const nav = rail.current!.querySelector<HTMLElement>(".nav-desktop")!;
    const active = nav.querySelector<HTMLElement>(".active");
    if (!active) {
      nav.removeAttribute("data-indicator");
      return;
    }
    const position = () => {
      nav.style.setProperty("--indicator-y", active.offsetTop + "px");
      nav.style.setProperty("--indicator-h", active.offsetHeight + "px");
      nav.setAttribute("data-indicator", "");
    };
    position();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    observer?.observe(nav);
    return () => observer?.disconnect();
  }, [highlighted, collapsed, weixinActive]);

  const inChat = isActive("chat") && !weixinActive;
  const primaryItems: SidebarItem[] = [
    { key: "dashboard", label: "工作台", mobileLabel: "工作台", icon: <LayoutDashboard size={18} />, href: appRouteHash({ section: "dashboard" }), active: isActive("dashboard"), current: isActive("dashboard") ? "page" : undefined, prefetch: "dashboard", onClick: () => onSelectNav("dashboard") },
    { key: "chat", label: "对话", icon: <MessageCircle size={18} />, href: appRouteHash({ section: "chat" }), active: inChat, current: inChat ? "page" : undefined, prefetch: "chat", onClick: () => onSelectNav("chat") },
    { key: "works", label: "我的作品", mobileLabel: "作品", icon: <GalleryThumbnails size={18} />, href: appRouteHash({ section: "works" }), active: isActive("works"), current: isActive("works") ? "page" : undefined, prefetch: "works", onClick: () => onSelectNav("works") },
    { key: "skills", label: "技能中心", mobileLabel: "技能", icon: <BookOpen size={18} />, href: appRouteHash({ section: "skills" }), active: isActive("skills"), current: isActive("skills") ? "page" : undefined, prefetch: "skills", onClick: () => onSelectNav("skills") },
    { key: "settings", label: "设置", icon: <Settings size={18} />, href: appRouteHash({ section: "settings", page: "overview" }), active: isActive("settings"), current: isActive("settings") ? "page" : undefined, prefetch: "settings", onClick: () => onSelectNav("settings") }
  ];
  const [dashboard, chat, works, skills, settings] = primaryItems;
  const desktopItems = [dashboard, chat, works, skills];

  // Destinations are real links so they can be opened in a new tab or copied.
  // A plain click still routes inside the app; modified clicks are left to the browser.
  function followInApp(event: MouseEvent<HTMLAnchorElement>, open: () => void) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open();
  }

  function renderItem(item: SidebarItem, extraClass = "") {
    return (
      <a
        className={`nav-item ${item.active ? "active" : ""} ${extraClass}`.trim()}
        key={item.key}
        href={item.href}
        onClick={(event) => followInApp(event, item.onClick)}
        onMouseEnter={() => item.prefetch && onPrefetchPage(item.prefetch)}
        onFocus={() => item.prefetch && onPrefetchPage(item.prefetch)}
        aria-current={item.current}
        aria-label={item.label}
        title={collapsed ? item.label : undefined}
        draggable={false}
      >
        {item.icon}<span>{extraClass === "mobile-nav-item" ? item.mobileLabel ?? item.label : item.label}</span>
      </a>
    );
  }

  return (
    <aside ref={rail} className={`sidebar context-navigation shell-light${collapsed ? " collapsed" : ""}`}>
      {widthKey && !collapsed && <div role="separator" className="rail-grip" aria-label="侧边栏宽度" aria-orientation="vertical"
        aria-valuenow={width} aria-valuemin={176} aria-valuemax={320} tabIndex={0} title="拖动调整宽度，双击恢复默认"
        onDoubleClick={() => resize(176, true)}
        onKeyDown={event => {
          const values: Record<string, number> = { ArrowLeft: width - 8, ArrowRight: width + 8, Home: 176, End: 320 };
          if (!(event.key in values)) return;
          event.preventDefault();
          resize(values[event.key], true);
        }}
        onPointerDown={event => {
          if (event.button !== 0) return;
          dragOffset.current = event.clientX - width;
          event.currentTarget.setPointerCapture(event.pointerId);
          rail.current!.dataset.resizing = "";
        }}
        onPointerMove={event => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(event.clientX - dragOffset.current, false);
        }}
        onPointerUp={event => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(event.clientX - dragOffset.current, true);
        }}
        onPointerCancel={() => resize(width, false)}
        onLostPointerCapture={() => { delete rail.current!.dataset.resizing; }}
      />}
      <div className="brand">
        <button className="brand-home" type="button" onClick={onGoHome} aria-label="返回首页" title="返回首页">
          <span className="brand-mark" aria-hidden="true">
            <img className="brand-mark-image" src="/tuantuan-mark.svg" alt="" />
          </span>
          <span className="brand-copy">
            <strong>
              <BrandWordmark />
            </strong>
            <small>理解你的想法，帮你把事情做好。</small>
          </span>
        </button>
        <button
          className="sidebar-toggle sidebar-header-toggle"
          type="button"
          onClick={onToggle}
          title={collapsed ? "展开侧边栏" : "收起侧边栏"}
          aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}
          aria-expanded={!collapsed}
          aria-controls="app-primary-navigation"
        >
          {collapsed ? (
            <span className="sidebar-toggle-logo" aria-hidden="true">
              <img src="/tuantuan-mark.svg" alt="" />
            </span>
          ) : null}
          <PanelLeft className="sidebar-toggle-icon" size={20} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      <nav className="nav nav-desktop" id="app-primary-navigation" aria-label="主导航">
        {desktopItems.map((item) => renderItem(item))}
        {collapsed && renderItem(settings)}
      </nav>

      <nav className="nav nav-mobile" aria-label="移动端主导航" ref={mobileNavRef}>
        {primaryItems.map((item) => renderItem(item, "mobile-nav-item"))}
      </nav>

      <div className="sidebar-identity-slot">
        {!collapsed && renderItem(settings, "sidebar-footer-settings")}
        {identity}
        {weixinBot?.connected && onOpenWeixin && <WeixinBotEntry active={weixinActive} unreadCount={weixinBot.unread_count} enabled={weixinBot.enabled} error={weixinBot.error} onOpen={onOpenWeixin} />}
        <ThemeToggleButton className="sidebar-theme-toggle" />
      </div>
    </aside>
  );
});
