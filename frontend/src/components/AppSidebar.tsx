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

/** 主导航按账号记住桌面宽度，临时展开时保持正文位置不动。 */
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

  const rail = useRef<HTMLElement>(null);
  const dragOffset = useRef(0);
  const hoverTimer = useRef<number>(0);
  const [preview, setPreview] = useState(false);
  const [width, setWidth] = useState(176);
  const folded = collapsed && !preview;
  const stopPreview = () => {
    window.clearTimeout(hoverTimer.current);
    setPreview(false);
  };

  useLayoutEffect(() => {
    if (!widthKey) return;
    const saved = Number(readStorageItem(widthKey));
    const initial = saved >= 176 && saved <= 320 ? saved : 176;
    setWidth(initial);
    const shell = rail.current!.parentElement!;
    shell.style.setProperty("--sidebar-width", initial + "px");
    return () => { shell.style.removeProperty("--sidebar-width"); };
  }, [widthKey]);

  useEffect(() => {
    stopPreview();
    return () => window.clearTimeout(hoverTimer.current);
  }, [collapsed, activeView]);

  useEffect(() => {
    if (!preview) return;
    // 悬停展开时焦点可能仍在正文，Escape 也应收起浮层。
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPreview(false);
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [preview]);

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
  }, [highlighted, folded, collapsed, weixinActive]);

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
        onClick={(event) => { stopPreview(); followInApp(event, item.onClick); }}
        onMouseEnter={() => item.prefetch && onPrefetchPage(item.prefetch)}
        onFocus={() => item.prefetch && onPrefetchPage(item.prefetch)}
        aria-current={item.current}
        aria-label={item.label}
        title={folded ? item.label : undefined}
        draggable={false}
      >
        {item.icon}<span>{extraClass === "mobile-nav-item" ? item.mobileLabel ?? item.label : item.label}</span>
      </a>
    );
  }

  return (
    <aside ref={rail} className={`sidebar context-navigation shell-light${folded ? " collapsed" : ""}`}
      data-floating={collapsed && preview || undefined}
      onMouseLeave={event => {
        if (!event.currentTarget.querySelector(".nav-desktop :focus-visible")) stopPreview();
      }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) stopPreview(); }}>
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
              <svg viewBox="0 0 124 24" role="img" aria-label="TuanTuan" fill="currentColor" fillRule="evenodd">
                {[2, 62].map(x => (
                  <g key={x} transform={`translate(${x} 0) skewX(-10)`}>
                    <path d="M0 6Q.6 1 6 1H23Q22 6 17 6H13V18Q13 23 7 23V6Z" />
                    <path d="M15 8H20V17Q20 19 22 19Q24.5 19 24.5 16V8H29.5V23H25V21Q23 23.5 20 23.5Q15 23.5 15 18Z" />
                    <path d="M42.5 9.5V8H47V23H42.5V21.5Q41 23.5 38 23.5C29 23.5 29 7.5 38 7.5Q41 7.5 42.5 9.5ZM39.5 12C35 12 35 19 39.5 19S44 12 39.5 12Z" />
                    <path d="M49 23V8H53.5V10Q55 7.5 58.5 7.5Q63.5 7.5 63.5 13V23H58.5V14Q58.5 12 56.5 12Q54 12 54 15V23Z" />
                  </g>
                ))}
              </svg>
            </strong>
            <small>理解你的想法，帮你把事情做好。</small>
          </span>
        </button>
        <button
          className="sidebar-toggle sidebar-header-toggle"
          type="button"
          onClick={onToggle}
          title={preview ? "固定侧边栏" : collapsed ? "展开侧边栏" : "收起侧边栏"}
          aria-label={preview ? "固定侧边栏" : collapsed ? "展开侧边栏" : "收起侧边栏"}
          aria-expanded={!folded}
          aria-controls="app-primary-navigation"
        >
          {folded ? (
            <span className="sidebar-toggle-logo" aria-hidden="true">
              <img src="/tuantuan-mark.svg" alt="" />
            </span>
          ) : null}
          <PanelLeft className="sidebar-toggle-icon" size={20} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      <nav className="nav nav-desktop" id="app-primary-navigation" aria-label="主导航"
        onMouseEnter={() => {
          if (folded && window.matchMedia("(hover: hover)").matches) hoverTimer.current = window.setTimeout(() => setPreview(true), 240);
        }}
        onMouseLeave={() => window.clearTimeout(hoverTimer.current)}
        onFocus={event => { if (collapsed && event.target.matches(":focus-visible")) setPreview(true); }}>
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
