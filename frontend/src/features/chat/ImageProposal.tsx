import { useEffect, useState } from "react";
import { ApiError } from "../../api/client";
import { statusText, type StudioApi } from "../product/useImageWorkspace";
import type { StudioTask } from "../product/imageStudioApi";
import { ImageGenerationProgress } from "./ImageGenerationProgress";
import { GeneratedImage } from "./GeneratedImage";
import type { ChatImageProposal } from "./types";
import "./results.css";

type ProposalStatus =
  | { kind: "checking" | "missing" | "readError" }
  | { kind: "task"; task: StudioTask };

export function ImageProposal({ proposal, api, onOpenHistory }: {
  proposal: ChatImageProposal;
  api: Pick<StudioApi, "task">;
  onOpenHistory: () => void;
}) {
  const requestId = proposal.request_id;
  const [status, setStatus] = useState<ProposalStatus>({ kind: "checking" });
  const [readVersion, setReadVersion] = useState(0);

  // 对话里的图片请求由后端直接提交，前端只读取任务状态：进行中展示动画，完成展示结果图。
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function read() {
      try {
        const task = await api.task(requestId, controller.signal);
        if (controller.signal.aborted) return;
        if (task.id !== requestId) throw new Error("任务编号不一致");
        setStatus({ kind: "task", task });
        if (task.status === "running") timer = window.setTimeout(read, 2000);
      } catch (error) {
        if (controller.signal.aborted) return;
        setStatus(error instanceof ApiError && error.status === 404 ? { kind: "missing" } : { kind: "readError" });
      }
    }
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, requestId, readVersion]);

  function checkStatus() {
    setStatus({ kind: "checking" });
    setReadVersion(version => version + 1);
  }

  const task = status.kind === "task" ? status.task : null;
  if (task?.status === "running") return <section className="message-image-output" aria-label="图片生成提案"><ImageGenerationProgress /></section>;
  if (task?.status === "done") return <section className="message-image-output" aria-label="图片生成提案">{task.assets.map(asset => <GeneratedImage key={asset.id} asset={asset} prompt={task.prompt} />)}</section>;
  const canCheck = status.kind === "missing" || status.kind === "readError" || task?.status === "uncertain";
  return (
    <section className="chat-image-proposal" aria-label="图片生成提案">
      {status.kind === "checking" && <p role="status">正在查询图片任务…</p>}
      {status.kind === "missing" && <p role="status">暂未查到原任务，无法确认是否已受理。</p>}
      {status.kind === "readError" && <p role="alert">无法查询图片任务，请稍后查询原任务。</p>}
      {task && <p role="status">图片{statusText[task.status]}{task.error ? `：${task.error}` : ""}</p>}
      <div className="chat-image-proposal-actions">
        {canCheck && <button className="secondary-button" type="button" onClick={checkStatus}>查询原任务</button>}
        <button className="secondary-button" type="button" onClick={onOpenHistory}>查看图片创作历史</button>
      </div>
    </section>
  );
}
