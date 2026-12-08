import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import { statusText, type StudioApi } from "../product/useImageWorkspace";
import type { StudioTask } from "../product/imageStudioApi";
import { ImageGenerationProgress } from "./ImageGenerationProgress";
import { GeneratedImage } from "./GeneratedImage";
import type { ChatAttachment, ChatImageProposal } from "./types";
import "./results.css";

type ProposalStatus =
  | { kind: "checking" | "missing" | "readError" }
  | { kind: "task"; task: StudioTask };

/** 瞬时读取失败时，对同一任务自动重查的最多次数；只读取状态，不会重新提交生成。 */
const MAX_READ_FAILURES = 4;

/** 读取原图片任务，通过 onAssets 回报成品回执，通过 onPreviewReadyChange 回报浏览器加载结果。 */
export function ImageProposal({ proposal, api, onOpenHistory, onAssets, onPreviewReadyChange }: {
  proposal: ChatImageProposal;
  api: Pick<StudioApi, "task"> & Partial<Pick<StudioApi, "waitForTask">>;
  onOpenHistory: () => void;
  onAssets?: (assets: ChatAttachment[], durationMs: number | null) => void;
  onPreviewReadyChange?: (id: string, ready: boolean) => void;
}) {
  const requestId = proposal.request_id;
  const [status, setStatus] = useState<ProposalStatus>({ kind: "checking" });
  const [readVersion, setReadVersion] = useState(0);
  const onAssetsRef = useRef(onAssets);
  onAssetsRef.current = onAssets;

  // 对话里的图片请求由后端直接提交，前端只读取任务状态：进行中展示动画，完成展示结果图。
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let failures = 0;
    async function read() {
      try {
        const task = await api.task(requestId, controller.signal);
        if (controller.signal.aborted) return;
        if (task.id !== requestId) throw new Error("任务编号不一致");
        failures = 0;
        setStatus({ kind: "task", task });
        if (task.status !== "running") return;
        // 首次读取可恢复历史任务，在线等待可以在下一轮轮询之前拿到最终状态。
        try {
          while (!controller.signal.aborted && api.waitForTask) {
            const update = await api.waitForTask(requestId, controller.signal);
            if (controller.signal.aborted) return;
            if (update?.id !== requestId) break;
            if (update.status === "running") continue;
            setStatus({ kind: "task", task: update });
            return;
          }
        } catch {
          // 通知连接断开时，用同一任务编号恢复查询。
        }
        if (!controller.signal.aborted) timer = window.setTimeout(read, 2000);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 404) { setStatus({ kind: "missing" }); return; }
        failures += 1;
        if (failures < MAX_READ_FAILURES) { timer = window.setTimeout(read, 2000 * failures); return; }
        setStatus({ kind: "readError" });
      }
    }
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, requestId, readVersion]);

  const completed = status.kind === "task" && status.task.status === "done" ? status.task : null;
  useEffect(() => {
    onAssetsRef.current?.(completed?.assets ?? [], completed?.duration_ms ?? null);
  }, [completed]);

  function checkStatus() {
    setStatus({ kind: "checking" });
    setReadVersion(version => version + 1);
  }

  const task = status.kind === "task" ? status.task : null;
  if (status.kind === "checking" || task?.status === "running") {
    return <section className="message-image-output" aria-label="图片生成提案">
      <ImageGenerationProgress statusLabel={status.kind === "checking" ? "正在查询图片任务" : undefined} />
    </section>;
  }
  if (task?.status === "done") return <section className="message-image-output" aria-label="图片生成提案">
    {task.assets.map(asset => <GeneratedImage key={asset.id} asset={asset} prompt={task.prompt} onPreviewReadyChange={onPreviewReadyChange} />)}
  </section>;
  const canCheck = status.kind === "missing" || status.kind === "readError" || task?.status === "uncertain";
  return (
    <section className="chat-image-proposal" aria-label="图片生成提案">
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
