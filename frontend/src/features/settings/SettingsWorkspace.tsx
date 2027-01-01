import { useEffect, useRef, type ReactNode } from "react";
import { appRouteHash, type SettingsPage } from "../../routing";
import { settingsPages, settingsSections } from "./settingsSections";
import { SettingsSearch } from "./SettingsSearch";
import "./settings-workspace.css";
import "./settings-pages.css";

/** 设置页外壳：宽屏左侧固定分区导航，窄屏改为标题下方的横向分区标签；右侧统一页面标题与内容面板。 */
export function SettingsWorkspace({ page, children }: { page: SettingsPage; children: ReactNode }) {
  const section = settingsSections[page];
  const tabs = useRef<HTMLElement>(null);
  // 窄屏切换分区后，把当前标签滚到中间，两侧渐隐提示还有其他分区。
  useEffect(() => {
    tabs.current?.querySelector<HTMLElement>("[aria-current=page]")?.scrollIntoView?.({ block: "nearest", inline: "center" });
  }, [page]);
  const links = (className: string) => settingsPages.map((id) => {
    const Icon = settingsSections[id].icon;
    return (
      <a key={id} className={className} href={appRouteHash({ section: "settings", page: id })} aria-current={id === page ? "page" : undefined}>
        <Icon size={16} aria-hidden="true" /><span>{settingsSections[id].title}</span>
      </a>
    );
  });
  return (
    <section className={`settings-workspace settings-${page}`}>
      {/* 容器查询不能改写容器自身，分栏放在内层元素上。 */}
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分区">
          <span className="settings-nav-title">设置</span>
          <SettingsSearch />
          {links("settings-nav-item")}
        </nav>
        <div className="settings-main">
          <header className="settings-page-header">
            <h1>{section.title}</h1>
            <p>{section.description}</p>
          </header>
          <div className="settings-compact-search"><SettingsSearch /></div>
          <nav className="settings-tabs" aria-label="设置分区" ref={tabs}>{links("settings-tab")}</nav>
          {children}
        </div>
      </div>
    </section>
  );
}
