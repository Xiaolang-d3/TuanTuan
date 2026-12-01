import { createContext, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError } from "../../api/client";
import { sizeText, statusText, type StudioApi } from "../product/useImageWorkspace";
import { isImageStudioBusy, isImageStudioModelUnavailable, type StudioTask } from "../product/imageStudioApi";
import { migrateLegacyProposalReceipt, readProposalConfirmation, recordProposalRejection, recordProposalTask, reserveProposalAttempt } from "./imageProposalAttempts";
import { StudioModelPicker, useStudioModelPreview } from "../product/StudioModelPicker";
import { ImageGenerationProgress } from "./ImageGenerationProgress";
import { GeneratedImage } from "./GeneratedImage";
import type { ChatImageProposal } from "./types";
import "./results.css";

/** 确认前的模型/画幅选择卡片要投射到的输入框上方插槽；为空时不渲染选择卡片。 */
export const ImageProposalSlotContext = createContext<HTMLDivElement | null>(null);

type ProposalStatus =
  | { kind: "checking" | "submitting" | "missing" | "readError" | "storageUnavailable" }
  | { kind: "available"; revision: number }
  | { kind: "task"; task: StudioTask };

function defaultSize(sizes: string[]) { return sizes.includes("auto") ? "auto" : sizes[0] || ""; }

export function ImageProposal({ messageId, proposal, scope, api, onOpenHistory }: {
  messageId: number;
  proposal: ChatImageProposal;
  scope: string;
  api: Pick<StudioApi, "task" | "submitChatProposal" | "preview">;
  onOpenHistory: () => void;
}) {
  const requestId = proposal.request_id;
  const receiptKey = `tuantuan:chat-image-proposal:${JSON.stringify([scope, messageId, requestId])}`;
  const slot = useContext(ImageProposalSlotContext);
  const taskSeen = useRef(false);
  const submitting = useRef(false);
  const mounted = useRef(false);
  const [status, setStatus] = useState<ProposalStatus>({ kind: "checking" });
  const [submitError, setSubmitError] = useState("");
  const [readVersion, setReadVersion] = useState(0);
  const [selection, setSelection] = useState<{ profile: string | null; size: string | null }>({ profile: null, size: null });
  const preview = useStudioModelPreview(api, status.kind === "available", { operation: "image.generate", profile_id: selection.profile });
  const selected = preview.data?.selection;
  const sizes = selected?.sizes ?? [];
  const size = selection.size ?? defaultSize(sizes);
  const comparisonKey = preview.data?.comparison_key;
  const canConfirm = status.kind === "available" && !!preview.data?.eligible && !!comparisonKey && !!selected?.service_name && sizes.includes(size);

  useEffect(() => {
    mounted.current = true;
    void migrateLegacyProposalReceipt(receiptKey).catch(() => { /* Confirmation rechecks storage before dispatch. */ });
    return () => { mounted.current = false; };
  }, [receiptKey]);

  // Mount, polling and manual checks only read the original task ID.
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function read() {
      try {
        const task = await api.task(requestId, controller.signal);
        if (controller.signal.aborted || submitting.current) return;
        if (task.id !== requestId) throw new Error("任务编号不一致");
        taskSeen.current = true;
        void recordProposalTask(receiptKey).catch(() => { /* The GET result still describes the task. */ });
        setSubmitError("");
        setStatus({ kind: "task", task });
        if (task.status === "running") timer = window.setTimeout(read, 2000);
      } catch (error) {
        if (controller.signal.aborted || submitting.current) return;
        if (!(error instanceof ApiError && error.status === 404)) {
          setStatus({ kind: "readError" });
          return;
        }
        if (taskSeen.current) {
          setStatus({ kind: "missing" });
          return;
        }
        try {
          const revision = await readProposalConfirmation(receiptKey);
          if (controller.signal.aborted || submitting.current) return;
          setStatus(revision === null ? { kind: "missing" } : { kind: "available", revision });
        } catch {
          if (controller.signal.aborted || submitting.current) return;
          setStatus({ kind: "storageUnavailable" });
        }
      }
    }
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, requestId, receiptKey, readVersion]);

  function checkStatus() {
    setStatus({ kind: "checking" });
    setReadVersion(version => version + 1);
  }

  async function confirm() {
    if (status.kind !== "available" || !canConfirm || !selected || !comparisonKey || submitting.current || taskSeen.current) return;
    const revision = status.revision;
    submitting.current = true;
    setStatus({ kind: "submitting" });
    setSubmitError("");
    let reservationFailed = false;
    try {
      let reserved: boolean;
      try {
        reserved = await reserveProposalAttempt(receiptKey, revision);
      } catch {
        reservationFailed = true;
        return;
      }
      if (!reserved) return;

      try {
        const receipt = await api.submitChatProposal(messageId, requestId, {
          profile_id: selected.profile_id, size, comparison_key: comparisonKey,
        });
        if (receipt.id !== requestId) throw new Error("任务编号不一致");
      } catch (error) {
        const busy = isImageStudioBusy(error);
        if (busy || isImageStudioModelUnavailable(error)) {
          try {
            await recordProposalRejection(receiptKey, revision, busy ? "busy" : "modelUnavailable");
            if (mounted.current) setSubmitError(`图片任务未提交：${error.message}`);
          } catch {
            if (mounted.current) setSubmitError("无法安全保存提交记录。请查询原任务。");
          }
        } else if (mounted.current) {
          setSubmitError("未能确认提交结果。请查询原任务，系统不会自动重发。");
        }
      }
    } finally {
      submitting.current = false;
      if (mounted.current) {
        if (reservationFailed) setStatus({ kind: "storageUnavailable" });
        else checkStatus();
      }
    }
  }

  const task = status.kind === "task" ? status.task : null;
  // 选择阶段已经结束：进行中只展示点阵动画，完成后只展示结果图，不再保留提案卡片的标题/提示词/选择控件。
  if (task?.status === "running") return <section className="message-image-output" aria-label="图片生成提案"><ImageGenerationProgress /></section>;
  if (task?.status === "done") return <section className="message-image-output" aria-label="图片生成提案">{task.assets.map(asset => <GeneratedImage key={asset.id} asset={asset} prompt={task.prompt} />)}</section>;
  const canCheck = status.kind === "missing" || status.kind === "readError" || status.kind === "storageUnavailable" || task?.status === "uncertain";
  const card = (
    <section className="chat-image-proposal" aria-label="图片生成提案">
      <strong>图片生成提案</strong>
      <p className="chat-image-proposal-prompt">{proposal.prompt}</p>
      <p>确认后，图片服务只会收到上面的原样提示词，不会收到其他对话内容。</p>
      {status.kind === "available" && <StudioModelPicker label="图片模型" profileId={selection.profile} preview={preview} busy={false}
        onChange={profile => { preview.refresh(); setSelection({ profile, size: null }); }} />}
      {status.kind === "available" && selected && <label className="chat-image-proposal-size">画幅 {
        sizes.length === 1 && sizes.includes(size)
          ? <span>{sizeText(size)}</span>
          : <select aria-label="生成画幅" value={sizes.includes(size) ? size : ""} onChange={event => setSelection(old => ({ ...old, size: event.target.value }))}>
              <option value="" disabled>请选择画幅</option>
              {sizes.map(option => <option key={option} value={option}>{sizeText(option)}</option>)}
            </select>
      }</label>}
      {status.kind === "checking" && <p role="status">正在查询图片任务…</p>}
      {status.kind === "submitting" && <p role="status">正在提交图片任务…</p>}
      {status.kind === "missing" && <p role="status">暂未查到原任务，无法确认是否已受理。</p>}
      {status.kind === "readError" && <p role="alert">无法查询图片任务，请稍后查询原任务。</p>}
      {status.kind === "storageUnavailable" && <p role="status">无法访问安全的提交记录。可以继续查询原任务。</p>}
      {submitError && <p role="alert">{submitError}</p>}
      {task && <p role="status">图片{statusText[task.status]}{task.error ? `：${task.error}` : ""}</p>}
      <div className="chat-image-proposal-actions">
        {status.kind === "available" && <button className="primary-button" type="button" disabled={!canConfirm} onClick={() => void confirm()}>确认生成图片</button>}
        {canCheck && <button className="secondary-button" type="button" onClick={checkStatus}>查询原任务</button>}
        <button className="secondary-button" type="button" onClick={onOpenHistory}>查看图片创作历史</button>
      </div>
    </section>
  );
  // 任务已存在（失败/结果不确定）：仍在消息气泡原位置展示状态，不走选择阶段的输入框插槽。
  if (task) return card;
  // 选择阶段：像智能体的澄清交互一样，投射到输入框上方，不在消息列表里单独起一条会话。
  return slot ? createPortal(card, slot) : null;
}
