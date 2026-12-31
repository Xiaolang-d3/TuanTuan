import { useEffect, useRef, useState } from "react";
import {
  Archive,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Film,
  Link2,
  RefreshCw,
  RotateCcw,
  Trash2,
  XCircle,
} from "lucide-react";
import { StatusBadge } from "../../components/ui/StatusBadge";
import { downloadBlob } from "../chat/result-files";
import { StudioDialog } from "./StudioMedia";
import { VideoStagePlayer } from "./VideoStagePlayer";
import {
  formatTimecode,
  omniSummary,
  VIDEO_MODE_TEXT,
  VIDEO_MOTION_TEXT,
  videoTaskStatus,
  videoFailureMessage,
  type VideoStatus,
  type VideoStudioApi,
  type VideoTask,
} from "./videoStudioApi";

function statusTone(status: VideoStatus): "neutral" | "success" | "warning" | "danger" | "info" {
  if (status === "done") return "success";
  if (status === "failed") return "danger";
  if (status === "uncertain") return "warning";
  if (status === "queued" || status === "running") return "info";
  return "neutral";
}

function dataUrlToBlob(dataUrl: string): { blob: Blob; ext: string } {
  const [header = "", payload = ""] = dataUrl.split(",", 2);
  if (header.includes("image/svg+xml")) {
    return {
      blob: new Blob([decodeURIComponent(payload)], { type: "image/svg+xml;charset=utf-8" }),
      ext: "svg",
    };
  }
  if (header.includes(";base64")) {
    const raw = atob(payload);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    return { blob: new Blob([bytes], { type: "image/png" }), ext: "png" };
  }
  return { blob: new Blob([dataUrl], { type: "text/plain;charset=utf-8" }), ext: "txt" };
}

type VideoTaskDetailProps = {
  api: VideoStudioApi;
  task: VideoTask;
  hasParentTask?: boolean;
  navigation?: { index: number; total: number; onStep: (step: -1 | 1) => void };
  onSelectTask?: (taskId: string) => void;
  onClose: () => void;
  onReuse: (task: VideoTask) => void;
  onExtendFromTail: (task: VideoTask, frameUrl: string) => void;
  onArchive: (taskId: string) => Promise<void>;
  onCancel: (taskId: string) => void;
  onVerifyUncertain: (taskId: string) => Promise<void>;
  onDelete: (taskId: string) => Promise<void>;
  onOpenWorks?: () => void;
};

/**
 * 视频任务详情弹窗：展示真实视频播放舞台、参数元数据、镜头溯源及操作。
 * @param props 视频 API 客户端、当前任务与操作回调。
 */
export function VideoTaskDetail({
  api,
  task,
  hasParentTask = false,
  navigation,
  onSelectTask,
  onClose,
  onReuse,
  onExtendFromTail,
  onArchive,
  onCancel,
  onVerifyUncertain,
  onDelete,
  onOpenWorks,
}: VideoTaskDetailProps) {
  const [hasAudio, setHasAudio] = useState<boolean>();
  const [copyMessage, setCopyMessage] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [capturedUrl, setCapturedUrl] = useState<string | null>(null);
  const downloadAbort = useRef<AbortController | null>(null);

  useEffect(() => () => downloadAbort.current?.abort(), []);

  // 播放器内的方向键已用于逐帧定位（会 preventDefault），其余位置的 ←/→ 用于切换上一条/下一条。
  useEffect(() => {
    if (!navigation) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if ((event.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      navigation.onStep(event.key === "ArrowLeft" ? -1 : 1);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [navigation]);

  const createdTime = new Date(task.createdAt);
  const createdText = Number.isNaN(createdTime.getTime())
    ? task.createdAt
    : createdTime.toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });

  async function copyPrompt() {
    if (!navigator.clipboard?.writeText) {
      setCopyMessage("当前环境不支持剪贴板，请手动复制");
      return;
    }
    try {
      await navigator.clipboard.writeText(task.prompt);
      setCopyMessage("已复制提示词");
    } catch {
      setCopyMessage("复制失败，请手动复制");
    }
  }

  async function handleDownloadVideo() {
    if (busyAction) return;
    const controller = new AbortController();
    downloadAbort.current = controller;
    setBusyAction("download");
    setErrorMessage("");
    try {
      const blob = await api.videoFile(task.id, controller.signal);
      if (!controller.signal.aborted) {
        downloadBlob(blob, `${task.id}.mp4`);
        setActionMessage("视频已开始下载");
      }
    } catch (error) {
      if (!controller.signal.aborted) setErrorMessage(videoFailureMessage(error));
    } finally {
      if (!controller.signal.aborted) setBusyAction(null);
      downloadAbort.current = null;
    }
  }

  async function handleArchive() {
    if (busyAction || task.archived) return;
    setBusyAction("archive");
    setErrorMessage("");
    try {
      await onArchive(task.id);
      setActionMessage("已归档到我的作品");
    } catch (error) {
      setErrorMessage(videoFailureMessage(error));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleVerify() {
    if (busyAction) return;
    setBusyAction("verify");
    setErrorMessage("");
    try {
      await onVerifyUncertain(task.id);
      setActionMessage("已查询并同步最新任务状态");
    } catch (error) {
      setErrorMessage(videoFailureMessage(error));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDelete() {
    if (busyAction) return;
    setBusyAction("delete");
    setErrorMessage("");
    try {
      await onDelete(task.id);
      onClose();
    } catch (error) {
      setErrorMessage(videoFailureMessage(error));
      setBusyAction(null);
    }
  }

  function handleUseCapturedFrame(dataUrl: string, sec: number) {
    setCapturedUrl(dataUrl);
    setActionMessage(`已截取 ${formatTimecode(sec)} 画面，可点击“用当前截帧续拍”继续创作`);
  }

  function handleDownloadFrame(dataUrl: string, sec: number) {
    const { blob, ext } = dataUrlToBlob(dataUrl);
    downloadBlob(blob, `${task.id}-frame-${Math.round(sec)}s.${ext}`);
    setActionMessage(`已导出 ${formatTimecode(sec)} 画面帧`);
  }

  const inProgress = task.status === "queued" || task.status === "running";

  return (
    <StudioDialog title="视频详情" onClose={onClose}>
      <div className="studio-detail-content video-detail-content">
        <div className="video-detail-stage">
          {task.status === "done" ? (
            <VideoStagePlayer
              hasAudio={hasAudio}
              onAudioChange={setHasAudio}
              task={task}
              loadVideo={api.videoFile}
              loadThumbnail={api.thumbnail}
              onSaveFrame={handleUseCapturedFrame}
              onDownloadFrame={handleDownloadFrame}
            />
          ) : inProgress ? (
            <div className="studio-generation-animation video-detail-running">
              <span className="studio-dot-matrix" />
              <div className="video-detail-running-copy">
                <StatusBadge tone="info">{videoTaskStatus(task)} · {task.progress}%</StatusBadge>
                <p>已耗时 {formatTimecode(task.elapsedSec)}，完成后自动展示播放舞台</p>
                <div className="video-progress-track" aria-hidden="true">
                  <span style={{ width: `${task.progress}%` }} />
                </div>
                <button type="button" disabled={!!busyAction} onClick={() => void onCancel(task.id)}>
                  <XCircle size={15} aria-hidden="true" />停止跟踪
                </button>
              </div>
            </div>
          ) : (
            <div className="video-detail-state-box">
              <Film size={32} aria-hidden="true" />
              <StatusBadge tone={statusTone(task.status)}>{videoTaskStatus(task)}</StatusBadge>
              <p>{task.status === "cancelled" && !task.providerCancelled ? `请核对服务商记录 · ${task.serviceName} · ${task.id}` : task.error || "当前任务暂无可播放视频。"}</p>
            </div>
          )}
          {navigation && (
            <div className="video-detail-nav" role="group" aria-label="切换视频">
              <button type="button" aria-label="上一条视频" onClick={() => navigation.onStep(-1)}>
                <ChevronLeft size={16} aria-hidden="true" />
              </button>
              <span aria-live="polite">{navigation.index + 1} / {navigation.total}<small>← → 切换</small></span>
              <button type="button" aria-label="下一条视频" onClick={() => navigation.onStep(1)}>
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        <div className="studio-detail-info">
          <div className="video-detail-badges">
            <StatusBadge tone={statusTone(task.status)}>{videoTaskStatus(task)}</StatusBadge>
            <StatusBadge tone="neutral">{VIDEO_MODE_TEXT[task.mode]}</StatusBadge>
            {task.parentTaskId && <StatusBadge tone="info">续拍镜头</StatusBadge>}
          </div>

          {task.parentTaskId && hasParentTask && onSelectTask && (
            <div className="video-detail-parent">
              <span>续拍自上一镜头</span>
              <button
                type="button"
                className="video-inline-btn"
                onClick={() => onSelectTask(task.parentTaskId!)}
              >
                <Link2 size={13} aria-hidden="true" />查看上一镜头
              </button>
            </div>
          )}

          <div className="video-detail-prompt-head">
            <h3>画面描述</h3>
            <button type="button" className="video-inline-btn" onClick={() => void copyPrompt()}>
              {copyMessage === "已复制提示词" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              复制描述
            </button>
          </div>
          <p className="studio-prompt-text">{task.prompt}</p>
          {copyMessage && <p className="studio-muted" role="status">{copyMessage}</p>}

          {task.negativePrompt && (
            <>
              <h3>反向提示词</h3>
              <p className="studio-muted">{task.negativePrompt}</p>
            </>
          )}

          {(task.firstFrame || task.lastFrame) && (
            <div className="video-detail-frames">
              <h3>参考帧</h3>
              <div className="video-detail-frame-list">
                {task.firstFrame && (
                  <figure>
                    <img src={task.firstFrame.url} alt={`首帧：${task.firstFrame.label}`} />
                    <figcaption>首帧</figcaption>
                  </figure>
                )}
                {task.lastFrame && (
                  <figure>
                    <img src={task.lastFrame.url} alt={`尾帧：${task.lastFrame.label}`} />
                    <figcaption>尾帧</figcaption>
                  </figure>
                )}
              </div>
            </div>
          )}

          <dl>
            <dt>视频模型</dt>
            <dd>{task.modelName}</dd>
            <dt>模型服务</dt>
            <dd>{task.serviceName}</dd>
            <dt>视频规格</dt>
            <dd>{task.aspectRatio} · {task.resolution} · {task.durationSec} 秒</dd>
            {task.omniMedia && <><dt>参考素材</dt><dd>{omniSummary(task.omniMedia)}</dd></>}
            <dt>音频轨道</dt>
            <dd>{hasAudio === undefined ? "未知" : hasAudio ? "有音轨" : "无音轨"}</dd>
            {task.motionLevel && (
              <>
                <dt>运动强度</dt>
                <dd>{VIDEO_MOTION_TEXT[task.motionLevel]}</dd>
              </>
            )}
            {task.seed && (
              <>
                <dt>随机种子</dt>
                <dd>{task.seed}</dd>
              </>
            )}
            <dt>生成耗时</dt>
            <dd>{task.elapsedSec} 秒</dd>
            <dt>创建时间</dt>
            <dd><time dateTime={task.createdAt}>{createdText}</time></dd>
          </dl>

          {task.status === "uncertain" && task.canQuery !== false && (
            <p className="video-detail-hint" role="status">
              暂未确认生成结果，请先查询任务状态。系统不会自动重新提交，避免重复计费。
            </p>
          )}
          {task.error && task.status !== "uncertain" && (
            <p className="studio-error" role="alert">{task.error}</p>
          )}
          {errorMessage && <p className="studio-error" role="alert">{errorMessage}</p>}
          {actionMessage && <p className="video-detail-notice" role="status">{actionMessage}</p>}

          <div className="studio-actions">
            {task.status === "uncertain" && task.canQuery !== false && (
              <button
                type="button"
                className="studio-primary"
                disabled={!!busyAction}
                onClick={() => void handleVerify()}
              >
                <RefreshCw size={15} aria-hidden="true" />
                {busyAction === "verify" ? "正在查询…" : "查询任务状态"}
              </button>
            )}

            {task.status === "done" && (
              <>
                <button
                  type="button"
                  className="studio-primary"
                  disabled={!!busyAction}
                  onClick={() => void handleDownloadVideo()}
                >
                  <Download size={15} aria-hidden="true" />
                  {busyAction === "download" ? "正在下载…" : "下载 MP4"}
                </button>
                {task.archived ? (
                  <button type="button" onClick={onOpenWorks}>
                    <Archive size={15} aria-hidden="true" />已归档 · 查看作品
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!!busyAction}
                    onClick={() => void handleArchive()}
                  >
                    <Archive size={15} aria-hidden="true" />
                    {busyAction === "archive" ? "正在归档…" : "归档到我的作品"}
                  </button>
                )}
                {capturedUrl || task.lastFrame?.url || task.firstFrame?.url ? (
                  <button
                    type="button"
                    onClick={() => onExtendFromTail(task, (capturedUrl ?? task.lastFrame?.url ?? task.firstFrame?.url)!)}
                  >
                    <Film size={15} aria-hidden="true" />{capturedUrl ? "用当前截帧续拍" : "截取尾帧续拍"}
                  </button>
                ) : null}
              </>
            )}

            <button type="button" onClick={() => onReuse(task)}>
              <RotateCcw size={15} aria-hidden="true" />
              {task.status === "failed" || task.status === "cancelled" ? "复用参数重试" : "复用参数与描述"}
            </button>

            {!confirmingDelete && (
              <button type="button" disabled={!!busyAction} onClick={() => setConfirmingDelete(true)}>
                <Trash2 size={15} aria-hidden="true" />删除记录
              </button>
            )}
          </div>
          {/* 删除会同时移除服务器上的视频文件，在详情里二次确认，不再叠一层对话框。 */}
          {confirmingDelete && (
            <div className="video-detail-confirm" role="group" aria-label="确认删除">
              <p>删除后视频文件会一并移除，无法恢复。</p>
              <div className="studio-actions">
                <button type="button" autoFocus disabled={busyAction === "delete"} onClick={() => setConfirmingDelete(false)}>取消</button>
                <button type="button" className="video-batch-danger" disabled={!!busyAction} onClick={() => void handleDelete()}>
                  <Trash2 size={15} aria-hidden="true" />
                  {busyAction === "delete" ? "正在删除…" : "删除"}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </StudioDialog>
  );
}
