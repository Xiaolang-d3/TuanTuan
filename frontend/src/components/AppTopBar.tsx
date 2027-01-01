import type { ReactNode } from "react";

/** 工作区顶栏：只承载页面工具按钮，页面标题由各页面自己渲染。 */
export function AppTopBar({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return (
    <header className="app-topbar is-titleless">
      <div className="app-topbar-actions">{children}</div>
    </header>
  );
}
