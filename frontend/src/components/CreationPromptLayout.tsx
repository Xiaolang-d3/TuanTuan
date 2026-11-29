import type { ReactNode } from "react";
import "./CreationPromptLayout.css";

/** 工作台和所有对话共用的输入区布局。 */
export function CreationPromptLayout({ input, children, tools, modelPicker, actions }: {
  input: ReactNode;
  children?: ReactNode;
  tools: ReactNode;
  modelPicker?: ReactNode;
  actions: ReactNode;
}) {
  return <>
    {input}
    {children}
    <div className="creation-entry-footer">
      <div className="creation-entry-tools" role="group" aria-label="输入选项">{tools}</div>
      <div className="creation-entry-actions">
        {modelPicker && <div className="creation-entry-model">{modelPicker}</div>}
        {actions}
      </div>
    </div>
  </>;
}
