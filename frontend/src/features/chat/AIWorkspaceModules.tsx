import type { ReactNode } from "react";
import "./ai-workspace-modules.css";

/** 承载对话工作区容器；文件与知识管理已解耦至独立一级页面。 */
export function AIWorkspaceModules({ children }: {
  active?: boolean;
  children: ReactNode;
}) {
  return <div className="ai-workspace-modules">
    <div className="ai-workspace-body">
      <div className="ai-chat-module">{children}</div>
    </div>
  </div>;
}
