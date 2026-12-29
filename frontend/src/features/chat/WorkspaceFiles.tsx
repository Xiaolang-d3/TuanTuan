import { createContext, useContext, useState } from "react";
import { DocumentAttachmentButton } from "./DocumentAttachmentButton";
import { downloadBlob } from "./result-files";
import type { AgentRunResult } from "./types";

/** 按对话工作区内的相对路径下载智能体写入的文件。 */
export const WorkspaceFileLoaderContext = createContext<((path: string) => Promise<Blob>) | null>(null);

const WRITE_TOOLS = new Set(["write_file", "edit_file"]);

/** 返回本轮成功写入或修改的工作区文件路径，按首次出现顺序去重。 */
export function writtenWorkspaceFiles(agent?: AgentRunResult): string[] {
  const paths = (agent?.events ?? [])
    .filter(event => WRITE_TOOLS.has(event.tool_name) && event.status === "done")
    .map(event => event.data?.path)
    .filter((path): path is string => typeof path === "string" && path.length > 0);
  return [...new Set(paths)];
}

/** 在回答下方列出本轮生成的文件，点击后下载。 */
export function WorkspaceFiles({ agent }: { agent?: AgentRunResult }) {
  const load = useContext(WorkspaceFileLoaderContext);
  const [error, setError] = useState("");
  const paths = writtenWorkspaceFiles(agent);
  if (!load || !paths.length) return null;
  async function download(path: string) {
    setError("");
    try {
      downloadBlob(await load!(path), path.split("/").at(-1) ?? path);
    } catch {
      setError(`无法下载 ${path}`);
    }
  }
  return (
    <div className="message-attachments" role="group" aria-label="生成的文件">
      {paths.map(path => (
        <div key={path} className="chat-history-attachment">
          <DocumentAttachmentButton filename={path} actionLabel="下载" onPreview={() => void download(path)} />
        </div>
      ))}
      {error ? <span role="alert">{error}</span> : null}
    </div>
  );
}
