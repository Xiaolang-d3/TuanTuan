import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent } from "react";
import {
  Archive,
  ArrowLeftRight,
  ArrowUp,
  BellRing,
  CheckSquare,
  ChevronDown,
  Crop,
  Film,
  GalleryHorizontalEnd,
  ImagePlus,
  Info,
  LayoutGrid,
  Link2,
  Palette,
  Proportions,
  RefreshCw,
  RotateCcw,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  Upload,
  Video,
  Volume2,
  VolumeX,
  Wand2,
  X,
  XCircle,
} from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { Feedback } from "../../components/ui/Feedback";
import { Popover, PopoverContent } from "../../components/ui/Popover";
import { StatusBadge } from "../../components/ui/StatusBadge";
import { Switch } from "../../components/ui/Switch";
import { Tabs, TabsList, TabsTrigger } from "../../components/ui/tabs";
import { useStudioBlob } from "./StudioMedia";
import { VideoFrameCropDialog } from "./VideoFrameCropDialog";
import { VideoCardPreview } from "./VideoStagePlayer";
import { VideoTaskDetail } from "./VideoTaskDetail";
import {
  aspectRatioFromDimensions,
  CAMERA_MOTION_CHIPS,
  enhanceVideoPrompt,
  estimateGenerationCostUsd,
  estimateGenerationSeconds,
  formatEstimatedCost,
  formatTimecode,
  VIDEO_ENHANCE_MODES,
  VIDEO_MODE_TEXT,
  VIDEO_MOTION_TEXT,
  VIDEO_PROMPT_EXAMPLES,
  VIDEO_STATUS_TEXT,
  VIDEO_STYLE_PRESETS,
  videoFailureMessage,
  type VideoAspectRatio,
  type VideoEnhanceMode,
  type VideoFrameRef,
  type VideoMode,
  type VideoModelOption,
  type VideoModelPreview,
  type VideoMotionLevel,
  type VideoReferenceCandidate,
  type VideoResolution,
  type VideoStatus,
  type VideoStudioApi,
  type VideoStylePreset,
  type VideoTask,
} from "./videoStudioApi";
import "./ImageWorkspace.css";
import "./VideoWorkspace.css";

type GalleryLayout = "grid" | "natural";
type ModeFilter = VideoMode | "";
type StatusFilter = VideoStatus | "";

const MAX_ACTIVE_TASKS = 2;
const POLL_INTERVAL_MS = 3000;

type PersistedVideoDraft = {
  mode: VideoMode;
  modelId: string;
  prompt: string;
  stylePreset: VideoStylePreset;
  aspectRatio: VideoAspectRatio;
  durationSec: number;
  resolution: VideoResolution;
  withAudio: boolean;
  motionLevel: VideoMotionLevel;
  negativePrompt: string;
  seed: string;
  firstFrame?: VideoFrameRef;
  lastFrame?: VideoFrameRef;
};

function readStoredVideoDraft(key: string): Partial<PersistedVideoDraft> {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return {};
    return JSON.parse(raw) as Partial<PersistedVideoDraft>;
  } catch {
    return {};
  }
}

function serializeFrameForStorage(frame: VideoFrameRef | undefined): VideoFrameRef | undefined {
  if (!frame || frame.url.startsWith("blob:")) return undefined;
  return frame;
}

function writeStoredVideoDraft(key: string, draft: PersistedVideoDraft) {
  try {
    sessionStorage.setItem(
      key,
      JSON.stringify({
        ...draft,
        firstFrame: serializeFrameForStorage(draft.firstFrame),
        lastFrame: serializeFrameForStorage(draft.lastFrame),
      }),
    );
  } catch {
    // 浏览器禁用或配额受限时忽略本地草稿写入。
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("无法读取文件内容"));
    reader.readAsDataURL(blob);
  });
}

function probeImageDimensions(url: string): Promise<{ width: number; height: number }> {
  return new Promise(resolve => {
    const probe = new Image();
    const timer = window.setTimeout(() => resolve({ width: 1280, height: 720 }), 150);
    probe.onload = () => {
      window.clearTimeout(timer);
      resolve({ width: probe.naturalWidth || 1280, height: probe.naturalHeight || 720 });
    };
    probe.onerror = () => {
      window.clearTimeout(timer);
      resolve({ width: 1280, height: 720 });
    };
    probe.src = url;
  });
}

function toggleMotionChipInText(current: string, chip: string): string {
  if (current.includes(chip)) {
    return current
      .replace(new RegExp(`[，,\\s]*${chip}[，,\\s]*`, "g"), "，")
      .replace(/^[，,\s]+|[，,\s]+$/g, "");
  }
  const trimmed = current.trim();
  return trimmed ? `${trimmed.replace(/[，,]+$/, "")}，${chip}` : `${chip}，`;
}

function CandidateThumb({
  candidate,
  selected,
  onChoose,
}: {
  candidate: VideoReferenceCandidate;
  selected: boolean;
  onChoose: (candidate: VideoReferenceCandidate) => void;
}) {
  const loadThumb = useCallback((_: string, signal?: AbortSignal) => candidate.loadThumb(signal), [candidate]);
  const thumb = useStudioBlob(candidate.id, loadThumb);
  return (
    <button
      type="button"
      className={`video-frame-choice${selected ? " is-selected" : ""}`}
      onClick={() => onChoose(candidate)}
    >
      {thumb.file ? (
        <img src={thumb.file.url} alt="" />
      ) : (
        <span className="video-frame-choice-placeholder">
          {thumb.error ? "无法预览" : "读取中…"}
        </span>
      )}
      <span>{candidate.label}</span>
    </button>
  );
}

type FrameSlotPopoverProps = {
  api: VideoStudioApi;
  enabled: boolean;
  slotLabel: string;
  frame: VideoFrameRef | undefined;
  disabled: boolean;
  onSelect: (frame: VideoFrameRef) => void;
  onClear: () => void;
  onCrop?: () => void;
};

function FrameSlotPopover({ api, enabled, slotLabel, frame, disabled, onSelect, onClear, onCrop }: FrameSlotPopoverProps) {
  const [open, setOpen] = useState(false);
  const [sourceTab, setSourceTab] = useState<"works" | "library">("works");
  const [candidates, setCandidates] = useState<VideoReferenceCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || !enabled) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError("");
    const loader = sourceTab === "works" ? api.listReferenceWorks(controller.signal) : api.listReferenceLibrary(controller.signal);
    void loader
      .then(items => {
        if (!controller.signal.aborted) setCandidates(items);
      })
      .catch(error => {
        if (!controller.signal.aborted) setLoadError(videoFailureMessage(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, enabled, open, sourceTab]);

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const dataUrl = await blobToDataUrl(file);
    const dims = await probeImageDimensions(dataUrl);
    onSelect({
      id: `upload-${Date.now()}`,
      label: file.name,
      url: dataUrl,
      width: dims.width,
      height: dims.height,
      source: "upload",
    });
    setOpen(false);
  }

  async function chooseCandidate(candidate: VideoReferenceCandidate) {
    setLoading(true);
    setLoadError("");
    try {
      const blob = await candidate.loadOriginal();
      const dataUrl = await blobToDataUrl(blob);
      const dims = candidate.width > 0 && candidate.height > 0
        ? { width: candidate.width, height: candidate.height }
        : await probeImageDimensions(dataUrl);
      onSelect({
        id: candidate.id,
        label: candidate.label,
        url: dataUrl,
        width: dims.width,
        height: dims.height,
        source: candidate.source,
      });
      setOpen(false);
    } catch (error) {
      setLoadError(videoFailureMessage(error));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="video-frame-slot">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="video-hidden-input"
        aria-label={`上传${slotLabel}图片`}
        onChange={event => void handleFileChange(event)}
      />
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger
          render={
            <button
              type="button"
              disabled={disabled}
              className={`video-frame-trigger${frame ? " has-frame" : ""}`}
              aria-label={frame ? `更换${slotLabel}：${frame.label}` : `选择${slotLabel}`}
            />
          }
        >
          {frame ? (
            <>
              <img src={frame.url} alt="" />
              <span className="video-frame-tag">{slotLabel}</span>
            </>
          ) : (
            <>
              <ImagePlus size={16} aria-hidden="true" />
              <span>{slotLabel}</span>
            </>
          )}
        </Popover.Trigger>
        <PopoverContent className="video-popover video-frame-popover" side="top" align="start" sideOffset={8}>
          <div className="video-popover-head">
            <strong>选择{slotLabel}</strong>
            <button
              type="button"
              className="video-inline-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={13} aria-hidden="true" />上传本地图片
            </button>
          </div>
          <div className="video-popover-tabs" role="group" aria-label="图片来源">
            <button
              type="button"
              aria-pressed={sourceTab === "works"}
              onClick={() => setSourceTab("works")}
            >
              我的作品
            </button>
            <button
              type="button"
              aria-pressed={sourceTab === "library"}
              onClick={() => setSourceTab("library")}
            >
              资料库
            </button>
          </div>
          {loadError && <p className="studio-error" role="alert">{loadError}</p>}
          {loading ? (
            <p className="studio-muted" role="status">正在读取图片…</p>
          ) : candidates.length === 0 ? (
            <p className="studio-muted">{sourceTab === "works" ? "还没有可用作品图片。" : "资料库暂无可用图片。"}</p>
          ) : (
            <div className="video-frame-choices">
              {candidates.map(item => (
                <CandidateThumb
                  key={item.id}
                  candidate={item}
                  selected={frame?.id === item.id}
                  onChoose={chosen => void chooseCandidate(chosen)}
                />
              ))}
            </div>
          )}
        </PopoverContent>
      </Popover.Root>
      {frame && (
        <button
          type="button"
          className="video-frame-clear"
          aria-label={`移除${slotLabel}`}
          onClick={onClear}
        >
          <X size={12} aria-hidden="true" />
        </button>
      )}
      {frame && onCrop && (
        <button
          type="button"
          className="video-frame-crop"
          title="裁剪构图与安全区预检"
          aria-label={`裁剪${slotLabel}构图`}
          onClick={onCrop}
        >
          <Crop size={11} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export type VideoWorkspaceProps = {
  api: VideoStudioApi;
  enabled: boolean;
  accountKey?: string | number;
  initialTaskId?: string;
  onOpenSettings: () => void;
  onOpenWorks?: () => void;
  onOpenChat?: () => void;
  onOpenLibrary?: () => void;
};

/**
 * 视频创作工作台：连接真实模型能力、作品/资料库素材与视频任务接口。
 * @param props 视频 API 客户端、就绪状态与页面导航回调。
 */
export function VideoWorkspace({ api, enabled, accountKey, initialTaskId, onOpenSettings, onOpenWorks }: VideoWorkspaceProps) {
  const feedback = useContext(Feedback);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const storageKey = `tuantuan:video-studio:draft:${accountKey ?? "default"}`;
  const [initialDraft] = useState<Partial<PersistedVideoDraft>>(() => readStoredVideoDraft(storageKey));

  const [models, setModels] = useState<VideoModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState("");
  const [preview, setPreview] = useState<VideoModelPreview | null>(null);
  const [serviceReady, setServiceReady] = useState(true);

  const [galleryLayout, setGalleryLayout] = useState<GalleryLayout>("grid");
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [tasks, setTasks] = useState<VideoTask[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);

  const [query, setQuery] = useState("");
  const [modeFilter, setModeFilter] = useState<ModeFilter>("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("");

  const [mode, setMode] = useState<VideoMode>(() => initialDraft.mode ?? "text_to_video");
  const [modelId, setModelId] = useState<string>(() => initialDraft.modelId ?? "");
  const [prompt, setPrompt] = useState(() => initialDraft.prompt ?? "");
  const [stylePreset, setStylePreset] = useState<VideoStylePreset>(() => initialDraft.stylePreset ?? "none");
  const [enhanceMode, setEnhanceMode] = useState<VideoEnhanceMode>("balanced");
  const [promptBeforeEnhance, setPromptBeforeEnhance] = useState<string | null>(null);
  const [aspectRatio, setAspectRatio] = useState<VideoAspectRatio>(() => initialDraft.aspectRatio ?? "16:9");
  const [durationSec, setDurationSec] = useState<number>(() => initialDraft.durationSec ?? 5);
  const [resolution, setResolution] = useState<VideoResolution>(() => initialDraft.resolution ?? "1080p");
  const [withAudio, setWithAudio] = useState<boolean>(() => initialDraft.withAudio ?? true);
  const [motionLevel, setMotionLevel] = useState<VideoMotionLevel>(() => initialDraft.motionLevel ?? "normal");
  const [negativePrompt, setNegativePrompt] = useState(() => initialDraft.negativePrompt ?? "");
  const [seed, setSeed] = useState(() => initialDraft.seed ?? "");
  const [firstFrame, setFirstFrame] = useState<VideoFrameRef | undefined>(() => initialDraft.firstFrame);
  const [lastFrame, setLastFrame] = useState<VideoFrameRef | undefined>(() => initialDraft.lastFrame);
  const [parentTaskId, setParentTaskId] = useState<string | undefined>(undefined);
  const [boundaryConfirmed, setBoundaryConfirmed] = useState(false);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const [referenceVideo, setReferenceVideo] = useState<{ name: string; url: string }>();
  const videoSelection = useRef(0);

  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [croppingFirstFrame, setCroppingFirstFrame] = useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [pendingDraft, setPendingDraft] = useState<{
    prompt: string;
    mode: VideoMode;
    label: string;
  } | null>(null);

  const watchedIdsRef = useRef<Set<string>>(new Set());

  const selectedModel = useMemo<VideoModelOption | null>(() => {
    if (models.length === 0) return null;
    return models.find(item => item.id === modelId) ?? models[0];
  }, [modelId, models]);

  const videoEditing = Boolean(selectedModel?.supportsReferenceVideo);
  const followsFirstFrame = mode === "image_to_video" && selectedModel?.fixedParameters && selectedModel.name.toLowerCase() === "kling-v2-6";

  // 参考视频仅保留在当前模型的内存中，切换时作废尚在读取的文件。
  useEffect(() => {
    setReferenceVideo(undefined);
    setBoundaryConfirmed(false);
    return () => { videoSelection.current += 1; };
  }, [selectedModel?.id]);

  // 持久化当前草稿与参数到 sessionStorage。
  useEffect(() => {
    writeStoredVideoDraft(storageKey, {
      mode,
      modelId: selectedModel?.id ?? modelId,
      prompt,
      stylePreset,
      aspectRatio,
      durationSec,
      resolution,
      withAudio,
      motionLevel,
      negativePrompt,
      seed,
      firstFrame,
      lastFrame,
    });
  }, [
    aspectRatio,
    durationSec,
    firstFrame,
    lastFrame,
    mode,
    modelId,
    motionLevel,
    negativePrompt,
    prompt,
    resolution,
    seed,
    selectedModel?.id,
    storageKey,
    stylePreset,
    withAudio,
  ]);

  // 读取真实已配置的视频模型。
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setModelsLoading(true);
    setModelsError("");
    void api.listModels(controller.signal)
      .then(list => {
        if (controller.signal.aborted) return;
        setModels(list);
        if (list.length > 0 && !list.some(item => item.id === modelId)) {
          setModelId(list[0].id);
        }
      })
      .catch(error => {
        if (!controller.signal.aborted) setModelsError(videoFailureMessage(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setModelsLoading(false);
      });
    return () => controller.abort();
  }, [api, enabled, refreshTick]);

  // 读取视频用途模型准入预览。
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void api.preview(selectedModel?.id ?? null, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) setPreview(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreview(null);
      });
    return () => controller.abort();
  }, [api, enabled, refreshTick, selectedModel?.id]);

  // 读取历史任务列表（后端未接入时优雅降级为空列表并标记 serviceReady=false）。
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setHistoryLoading(true);
    setHistoryError("");
    const timer = window.setTimeout(() => {
      void api.history({
        limit: 24,
        q: query.trim() || undefined,
        mode: modeFilter || undefined,
        status: statusFilter || undefined,
        signal: controller.signal,
      })
        .then(result => {
          if (controller.signal.aborted) return;
          setTasks(result.items);
          setServiceReady(result.serviceReady);
        })
        .catch(error => {
          if (!controller.signal.aborted) setHistoryError(videoFailureMessage(error));
        })
        .finally(() => {
          if (!controller.signal.aborted) setHistoryLoading(false);
        });
    }, query.trim() ? 200 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [api, enabled, modeFilter, query, refreshTick, statusFilter]);

  useEffect(() => {
    setFocusedTaskId(enabled && initialTaskId ? initialTaskId : null);
  }, [enabled, initialTaskId]);

  // 历史首页只包含最近 24 条，深链可单独读取旧任务并沿用列表的轮询和操作。
  const missingLinkedTask = initialTaskId && focusedTaskId === initialTaskId && !tasks.some(task => task.id === initialTaskId);
  useEffect(() => {
    if (!enabled || historyLoading || !initialTaskId || !missingLinkedTask) return;
    const controller = new AbortController();
    void api.task(initialTaskId, controller.signal).then(task => {
      if (!controller.signal.aborted) setTasks(prev => [task, ...prev]);
    }).catch(error => {
      if (controller.signal.aborted) return;
      setFocusedTaskId(null);
      setNotice(`无法打开视频任务：${videoFailureMessage(error)}`);
    });
    return () => controller.abort();
  }, [api, enabled, historyLoading, initialTaskId, missingLinkedTask]);

  const syncToastForTask = useCallback((task: VideoTask) => {
    if (!feedback || !watchedIdsRef.current.has(task.id)) return;
    const toastId = `watch:video:${task.id}`;
    if (task.status === "queued" || task.status === "running") {
      feedback.update(toastId, {
        title: `${task.modelName} · ${VIDEO_STATUS_TEXT[task.status]} ${task.progress}%`,
        type: "loading",
        timeout: 0,
      });
      return;
    }
    watchedIdsRef.current.delete(task.id);
    const isDone = task.status === "done";
    feedback.update(toastId, {
      title: `${task.modelName} 视频${VIDEO_STATUS_TEXT[task.status]}`,
      type: isDone ? "success" : "error",
      timeout: 8000,
      actionProps: {
        children: "查看结果",
        onClick: () => {
          feedback.close(toastId);
          setFocusedTaskId(task.id);
        },
      },
    });
  }, [feedback]);

  const activeTasks = useMemo(
    () => tasks.filter(item => item.status === "queued" || item.status === "running"),
    [tasks],
  );
  const activePollSignature = activeTasks.map(item => item.id).join(",");

  // 轮询所有进行中的真实任务，网络异常时转为结果待确认（不自动重发）。
  useEffect(() => {
    if (!enabled || !serviceReady || !activePollSignature) return;
    const ids = activePollSignature.split(",");
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void Promise.all(ids.map(async id => {
        try {
          const updated = await api.task(id, controller.signal);
          if (controller.signal.aborted) return;
          setTasks(prev => prev.map(item => (item.id === id ? updated : item)));
          syncToastForTask(updated);
        } catch (error) {
          if (controller.signal.aborted) return;
          setTasks(prev => prev.map(item => (item.id === id
            ? { ...item, status: "uncertain", error: `暂未确认结果：${videoFailureMessage(error)}。请查询状态，系统不会自动重发。` }
            : item)));
        }
      }));
    }, POLL_INTERVAL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [activePollSignature, api, enabled, serviceReady, syncToastForTask]);

  // 草稿恢复、目录刷新、模型切换和历史复用都可能带入当前模型不再支持的参数。
  const validMode = selectedModel?.modes.includes(mode);
  const validRatio = selectedModel?.aspectRatios.includes(aspectRatio);
  const validDuration = selectedModel?.durations.includes(durationSec);
  const validResolution = selectedModel?.resolutions.includes(resolution);
  useEffect(() => {
    if (!selectedModel) return;
    if (!validMode) {
      setMode(selectedModel.modes[0]);
      setParentTaskId(undefined);
    }
    if (!validRatio) setAspectRatio(selectedModel.aspectRatios[0]);
    if (!validDuration) setDurationSec(selectedModel.durations[0]);
    if (!validResolution) setResolution(selectedModel.resolutions[0]);
    if (!selectedModel.supportsAudio) setWithAudio(false);
    if (!selectedModel.supportsEndFrame) setLastFrame(undefined);
    if (!validMode || !validRatio || !validDuration || !validResolution) {
      setNotice(`已根据 ${selectedModel.name} 调整不支持的参数，请核对后再生成。`);
    }
  }, [selectedModel, validMode, validRatio, validDuration, validResolution]);

  function handleModeChange(nextMode: VideoMode) {
    if (selectedModel && !selectedModel.modes.includes(nextMode)) {
      setNotice(`${selectedModel.name} 暂不支持${VIDEO_MODE_TEXT[nextMode]}。`);
      return;
    }
    setMode(nextMode);
    if (nextMode === "text_to_video") setParentTaskId(undefined);
    setBoundaryConfirmed(false);
  }

  function watchTaskProgress(task: VideoTask) {
    watchedIdsRef.current.add(task.id);
    if (!feedback) {
      setNotice(`已开始关注「${task.modelName}」进度，完成后可在画廊直接播放。`);
      return;
    }
    feedback.add({
      id: `watch:video:${task.id}`,
      type: "loading",
      timeout: 0,
      title: `${task.modelName} · ${VIDEO_STATUS_TEXT[task.status]} ${task.progress}%`,
    });
  }

  async function cancelTask(taskId: string) {
    try {
      const updated = await api.cancel(taskId);
      setTasks(prev => prev.map(item => (item.id === taskId ? updated : item)));
      syncToastForTask(updated);
      setNotice("已取消视频生成任务。");
    } catch (error) {
      setNotice(`取消失败：${videoFailureMessage(error)}`);
    }
  }

  async function verifyUncertainTask(taskId: string) {
    const updated = await api.task(taskId);
    setTasks(prev => prev.map(item => (item.id === taskId ? updated : item)));
    setNotice(`已查询最新状态：${VIDEO_STATUS_TEXT[updated.status]}`);
  }

  function applyDraftImmediately(next: { prompt: string; mode: VideoMode }) {
    const targetMode = selectedModel && !selectedModel.modes.includes(next.mode) ? selectedModel.modes[0] : next.mode;
    setMode(targetMode);
    setPrompt(next.prompt);
    setPromptBeforeEnhance(null);
    setParentTaskId(undefined);
    setBoundaryConfirmed(false);
    setPendingDraft(null);
    requestAnimationFrame(() => promptInputRef.current?.focus({ preventScroll: true }));
  }

  function fillExample(label: string, examplePrompt: string, exampleMode: VideoMode) {
    if (prompt.trim() && prompt.trim() !== examplePrompt.trim()) {
      setPendingDraft({ prompt: examplePrompt, mode: exampleMode, label });
      return;
    }
    applyDraftImmediately({ prompt: examplePrompt, mode: exampleMode });
    setNotice(`已填入示例「${label}」，可继续调整后提交。`);
  }

  function reuseTask(task: VideoTask) {
    const targetModel = models.find(item => item.id === task.modelId) ?? selectedModel;
    if (targetModel) setModelId(targetModel.id);
    setMode(task.mode);
    setPrompt(task.prompt);
    setPromptBeforeEnhance(null);
    setAspectRatio(task.aspectRatio);
    setDurationSec(task.durationSec);
    setResolution(task.resolution);
    setWithAudio(targetModel ? targetModel.supportsAudio && task.withAudio : task.withAudio);
    setMotionLevel(task.motionLevel ?? "normal");
    setStylePreset("none");
    setNegativePrompt(task.negativePrompt ?? "");
    setSeed(task.seed ?? "");
    videoSelection.current += 1;
    setReferenceVideo(undefined);
    setFirstFrame(task.firstFrame);
    setLastFrame(!targetModel || targetModel.supportsEndFrame ? task.lastFrame : undefined);
    setParentTaskId(undefined);
    setBoundaryConfirmed(false);
    setFocusedTaskId(null);
    setNotice("已将参数与描述填回创作栏，尚未提交生成。");
    requestAnimationFrame(() => promptInputRef.current?.focus({ preventScroll: true }));
  }

  function extendFromTail(task: VideoTask, frameUrl: string) {
    const targetModel = !videoEditing && selectedModel?.modes.includes("image_to_video")
      ? selectedModel
      : models.find(item => !item.supportsReferenceVideo && item.modes.includes("image_to_video"));
    if (!targetModel) {
      setFocusedTaskId(null);
      setNotice("请先配置支持图生视频的模型再续拍。");
      return;
    }
    setModelId(targetModel.id);
    setMode("image_to_video");
    setFirstFrame({
      id: `tail-${task.id}-${Date.now()}`,
      label: `续拍首帧 · ${task.modelName}`,
      url: frameUrl,
      width: task.aspectRatio === "9:16" ? 720 : task.aspectRatio === "1:1" ? 960 : 1280,
      height: task.aspectRatio === "9:16" ? 1280 : task.aspectRatio === "1:1" ? 960 : 720,
      source: "captured",
    });
    setLastFrame(undefined);
    setParentTaskId(task.id);
    setAspectRatio(task.aspectRatio);
    setPrompt(`延续上一镜头的动作与光影，${task.prompt}`);
    setPromptBeforeEnhance(null);
    setBoundaryConfirmed(false);
    setFocusedTaskId(null);
    setNotice("已截取画面作为续拍首帧，可调整镜头描述后生成。");
    requestAnimationFrame(() => promptInputRef.current?.focus({ preventScroll: true }));
  }

  async function extendFromCard(task: VideoTask) {
    const directUrl = task.lastFrame?.url ?? task.firstFrame?.url;
    if (directUrl) {
      extendFromTail(task, directUrl);
      return;
    }
    try {
      const blob = await api.thumbnail(task.id);
      const dataUrl = await blobToDataUrl(blob);
      extendFromTail(task, dataUrl);
    } catch (error) {
      setNotice(`无法读取续拍参考帧：${videoFailureMessage(error)}`);
    }
  }

  function handleEnhancePrompt(nextMode: VideoEnhanceMode = enhanceMode) {
    setEnhanceMode(nextMode);
    if (promptBeforeEnhance === null) setPromptBeforeEnhance(prompt);
    setPrompt(enhanceVideoPrompt(prompt, mode, {
      frameLabel: videoEditing ? undefined : firstFrame?.label,
      style: stylePreset,
      enhanceMode: nextMode,
      withAudio: Boolean(selectedModel?.supportsAudio && withAudio),
    }));
    const modeInfo = VIDEO_ENHANCE_MODES.find(item => item.id === nextMode);
    setNotice(`已按「${modeInfo?.label ?? "综合润色"}」优化画面描述，如需恢复可点击“撤销润色”。`);
    promptInputRef.current?.focus({ preventScroll: true });
  }

  function handleUndoEnhance() {
    if (promptBeforeEnhance === null) return;
    setPrompt(promptBeforeEnhance);
    setPromptBeforeEnhance(null);
    setNotice("已恢复润色前的描述。");
  }

  async function adoptImageFileAsFirstFrame(file: File, sourceLabel: string) {
    if (selectedModel && !selectedModel.modes.includes("image_to_video")) {
      setNotice(`${selectedModel.name} 不支持图生视频，请切换模型后再添加参考图。`);
      return;
    }
    const dataUrl = await blobToDataUrl(file);
    const dims = await probeImageDimensions(dataUrl);
    setMode("image_to_video");
    setFirstFrame({
      id: `img-${Date.now()}`,
      label: file.name || sourceLabel,
      url: dataUrl,
      width: dims.width,
      height: dims.height,
      source: "upload",
    });
    setBoundaryConfirmed(false);
    setNotice(`已添加「${file.name || sourceLabel}」为首帧并切换至图生视频。`);
  }

  async function selectReferenceVideo(file?: File) {
    const selection = ++videoSelection.current;
    setBoundaryConfirmed(false);
    setReferenceVideo(undefined);
    setNotice("");
    if (!file) return;
    if (file.type !== "video/mp4") return setNotice("参考视频仅支持 MP4 格式。");
    if (file.size > 32 * 1024 * 1024) return setNotice("参考视频不能超过 32 MiB。");
    setNotice("正在读取参考视频…");
    try {
      const url = await blobToDataUrl(file);
      if (selection !== videoSelection.current) return;
      const video = document.createElement("video");
      video.preload = "metadata";
      video.onerror = () => {
        if (selection === videoSelection.current) setNotice("无法读取参考视频，请选择有效的 MP4 文件。");
      };
      video.onloadedmetadata = () => {
        if (selection !== videoSelection.current) return;
        if (!(video.duration > 0 && video.duration <= 10)) return setNotice("参考视频时长须在 10 秒以内。");
        if ([video.videoWidth, video.videoHeight].some(size => size < 720 || size > 3840)) {
          return setNotice("参考视频宽高须各为 720–3840 像素。");
        }
        setReferenceVideo({ name: file.name, url });
        setNotice("");
      };
      video.src = url;
    } catch (error) {
      if (selection === videoSelection.current) setNotice(videoFailureMessage(error));
    }
  }

  function handleDrop(event: DragEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsDragging(false);
    if (videoEditing) return void selectReferenceVideo(event.dataTransfer.files[0]);
    const file = Array.from(event.dataTransfer.files).find(item => item.type.startsWith("image/"));
    if (file) void adoptImageFileAsFirstFrame(file, "拖入图片");
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (videoEditing) return;
    const item = Array.from(event.clipboardData?.items ?? []).find(entry => entry.type.startsWith("image/"));
    const file = item?.getAsFile();
    if (!file) return;
    event.preventDefault();
    void adoptImageFileAsFirstFrame(file, "剪贴板截图");
  }

  const hasConfiguredModels = models.length > 0;
  const executionReady = hasConfiguredModels && serviceReady && preview?.eligible && preview.profile_id === selectedModel?.id;
  const reference = videoEditing ? referenceVideo : firstFrame;
  const needsBoundaryCheck = mode === "image_to_video" && !!reference && Boolean(selectedModel?.requiresBoundaryConfirmation);
  const missingReference = mode === "image_to_video" && !reference;
  const atConcurrencyLimit = activeTasks.length >= MAX_ACTIVE_TASKS;

  const canSubmit = enabled
    && executionReady
    && validMode && validRatio && validDuration && validResolution
    && !submitting
    && !atConcurrencyLimit
    && !!prompt.trim()
    && !missingReference
    && (!needsBoundaryCheck || boundaryConfirmed);

  async function submitGeneration(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit || !selectedModel) return;
    const activeStyle = VIDEO_STYLE_PRESETS.find(item => item.id === stylePreset);
    const cleanPrompt = activeStyle?.promptTag && !prompt.includes(activeStyle.promptTag)
      ? `${prompt.trim()}，${activeStyle.promptTag}`
      : prompt.trim();
    const requestId = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `vid-${Date.now()}`;

    setSubmitting(true);
    setNotice("");
    try {
      const created = await api.generate({
        request_id: requestId,
        mode,
        prompt: cleanPrompt,
        profile_id: selectedModel.id,
        aspect_ratio: aspectRatio,
        duration_sec: durationSec,
        resolution,
        with_audio: selectedModel.supportsAudio && withAudio,
        confirm_data_boundary: needsBoundaryCheck ? boundaryConfirmed : undefined,
        ...(videoEditing ? { reference_video: referenceVideo?.url } : {
          negative_prompt: negativePrompt.trim() || undefined,
          motion_level: selectedModel.supportsMotionLevel ? motionLevel : undefined,
          seed: seed.trim() || undefined,
          parent_task_id: mode === "image_to_video" ? parentTaskId : undefined,
          first_frame: mode === "image_to_video" && firstFrame
            ? { label: firstFrame.label, data_url: firstFrame.url, width: firstFrame.width, height: firstFrame.height }
            : undefined,
          last_frame: mode === "image_to_video" && selectedModel.supportsEndFrame && lastFrame
            ? { label: lastFrame.label, data_url: lastFrame.url, width: lastFrame.width, height: lastFrame.height }
            : undefined,
        }),
      });
      setTasks(prev => [created, ...prev]);
      setPrompt("");
      setPromptBeforeEnhance(null);
      setParentTaskId(undefined);
      setBoundaryConfirmed(false);
      setNotice(`已提交「${selectedModel.name}」视频任务。`);
    } catch (error) {
      setNotice(`提交失败：${videoFailureMessage(error)}`);
    } finally {
      setSubmitting(false);
    }
  }

  const hasFilter = Boolean(query.trim() || modeFilter || statusFilter);
  const focusedTask = useMemo(
    () => (focusedTaskId ? tasks.find(item => item.id === focusedTaskId) ?? null : null),
    [focusedTaskId, tasks],
  );
  const suggestedAspect = !videoEditing && !followsFirstFrame && mode === "image_to_video" && firstFrame
    ? aspectRatioFromDimensions(firstFrame.width, firstFrame.height)
    : null;
  const availableRatios = selectedModel?.aspectRatios ?? (["16:9", "9:16", "1:1"] as VideoAspectRatio[]);
  const availableDurations = selectedModel?.durations ?? [4, 5, 8];
  const availableResolutions = selectedModel?.resolutions ?? (["720p", "1080p"] as VideoResolution[]);
  const showAspectSuggestion = Boolean(
    suggestedAspect && suggestedAspect !== aspectRatio && availableRatios.includes(suggestedAspect),
  );
  const hasAdvancedParams = Boolean(
    resolution !== availableResolutions[availableResolutions.length - 1]
    || negativePrompt.trim()
    || seed.trim()
    || (selectedModel?.supportsMotionLevel && motionLevel !== "normal"),
  );
  const estSec = selectedModel
    ? estimateGenerationSeconds(selectedModel, durationSec, resolution, selectedModel.supportsAudio && withAudio)
    : 60;
  const estLabel = estSec >= 60
    ? `预计约 ${(estSec / 60).toFixed(1).replace(/\.0$/, "")} 分钟`
    : `预计约 ${estSec} 秒`;
  const estCostUsd = selectedModel
    ? estimateGenerationCostUsd(selectedModel, durationSec, resolution, selectedModel.supportsAudio && withAudio)
    : null;
  const costInfo = formatEstimatedCost(estCostUsd);
  const activeStyleInfo = VIDEO_STYLE_PRESETS.find(item => item.id === stylePreset) ?? VIDEO_STYLE_PRESETS[0];

  function toggleTaskSelected(taskId: string) {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(taskId)) {
        next.delete(taskId);
        return next;
      }
      next.add(taskId);
      return next;
    });
  }

  function selectAllVisible() {
    setSelectedIds(new Set(tasks.map(item => item.id)));
  }

  function selectFailedVisible() {
    const targets = tasks
      .filter(item => item.status === "failed" || item.status === "cancelled")
      .map(item => item.id);
    setSelectedIds(new Set(targets));
  }

  async function batchArchiveSelected() {
    const targets = tasks.filter(item => selectedIds.has(item.id) && item.status === "done" && !item.archived);
    if (targets.length === 0) {
      setNotice("所选项目中没有可归档的已完成视频。");
      return;
    }
    const settled = await Promise.allSettled(targets.map(item => api.archive(item.id)));
    const archivedIds = new Set(targets.filter((_, index) => settled[index].status === "fulfilled").map(item => item.id));
    setTasks(prev => prev.map(item => (archivedIds.has(item.id) ? { ...item, archived: true } : item)));
    setSelectedIds(new Set());
    setNotice(archivedIds.size > 0 ? `已批量归档 ${archivedIds.size} 条已完成视频。` : "批量归档失败，请重试。");
  }

  async function batchDeleteSelected() {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    const settled = await Promise.allSettled(ids.map(id => api.remove(id)));
    const deletedIds = new Set(ids.filter((_, index) => settled[index].status === "fulfilled"));
    setTasks(prev => prev.filter(item => !deletedIds.has(item.id)));
    setSelectedIds(new Set());
    setNotice(deletedIds.size > 0 ? `已删除选中的 ${deletedIds.size} 条视频记录。` : "删除失败，请重试。");
  }

  const serviceStatusMessage = !serviceReady
    ? "视频生成后端接口暂未接入，可先在此整理描述、风格与参考帧草稿。"
    : preview && !preview.eligible
      ? preview.error || preview.reason
      : "";

  return (
    <section className="studio video-studio" aria-label="视频创作工作台">
      <header className="studio-head">
        <div className="video-head-title">
          <p className="studio-kicker">创作空间</p>
          <h1>视频创作</h1>
        </div>
        <div className="studio-actions">
          {onOpenWorks && (
            <button type="button" onClick={onOpenWorks}>
              <GalleryHorizontalEnd size={16} aria-hidden="true" />我的作品
            </button>
          )}
          <button type="button" onClick={onOpenSettings}>
            <Settings2 size={16} aria-hidden="true" />配置模型
          </button>
        </div>
      </header>

      <div className="studio-tools video-tools">
        <div className="video-search-box">
          <input
            type="search"
            aria-label="搜索视频描述"
            placeholder="搜索视频描述或模型…"
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
          {query && (
            <button
              type="button"
              className="video-search-clear"
              aria-label="清空搜索"
              onClick={() => setQuery("")}
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="video-filter-pills" role="group" aria-label="创作模式">
          {([
            ["", "全部"],
            ["text_to_video", "文生视频"],
            ["image_to_video", "图生视频"],
          ] as const).map(([value, label]) => (
            <button
              key={label}
              type="button"
              aria-pressed={modeFilter === value}
              onClick={() => setModeFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>

        <select
          aria-label="任务状态"
          value={statusFilter}
          onChange={event => setStatusFilter(event.target.value as StatusFilter)}
        >
          <option value="">全部状态</option>
          {(Object.entries(VIDEO_STATUS_TEXT) as [VideoStatus, string][]).map(([key, label]) => (
            <option key={key} value={key}>{label}</option>
          ))}
        </select>

        <div className="video-filter-pills" role="group" aria-label="画廊视图">
          <button
            type="button"
            title="整齐网格（竖屏/方图防裁切）"
            aria-pressed={galleryLayout === "grid"}
            onClick={() => setGalleryLayout("grid")}
          >
            <LayoutGrid size={13} aria-hidden="true" />整齐
          </button>
          <button
            type="button"
            title="按视频真实画幅比例展示"
            aria-pressed={galleryLayout === "natural"}
            onClick={() => setGalleryLayout("natural")}
          >
            <Proportions size={13} aria-hidden="true" />原比例
          </button>
        </div>

        <button
          type="button"
          className={batchMode ? "video-batch-toggle is-active" : "video-batch-toggle"}
          aria-pressed={batchMode}
          disabled={tasks.length === 0}
          onClick={() => {
            setBatchMode(prev => !prev);
            setSelectedIds(new Set());
          }}
        >
          <CheckSquare size={15} aria-hidden="true" />批量管理
        </button>

        <span className="video-result-count">共 {tasks.length} 条</span>

        <button
          type="button"
          aria-label="刷新视频列表"
          onClick={() => setRefreshTick(tick => tick + 1)}
        >
          <RefreshCw size={16} aria-hidden="true" />
        </button>
      </div>

      <div className="studio-scroll" aria-label="视频创作历史" aria-busy={historyLoading}>
        {batchMode && tasks.length > 0 && (
          <div className="video-batch-bar" role="region" aria-label="批量管理操作栏">
            <span>已选 <strong>{selectedIds.size}</strong> 项</span>
            <div className="video-batch-actions">
              <button type="button" onClick={selectAllVisible}>全选当前</button>
              <button type="button" onClick={selectFailedVisible}>选中失败/已取消</button>
              <button type="button" disabled={selectedIds.size === 0} onClick={() => void batchArchiveSelected()}>
                <Archive size={13} aria-hidden="true" />批量归档
              </button>
              <button type="button" className="video-batch-danger" disabled={selectedIds.size === 0} onClick={() => void batchDeleteSelected()}>
                <Trash2 size={13} aria-hidden="true" />批量删除
              </button>
              <button
                type="button"
                onClick={() => {
                  setBatchMode(false);
                  setSelectedIds(new Set());
                }}
              >
                完成
              </button>
            </div>
          </div>
        )}

        {modelsError && <p className="studio-error" role="alert">无法读取视频模型：{modelsError}</p>}

        {!modelsLoading && !modelsError && !hasConfiguredModels && (
          <section className="studio-model-onboarding" aria-labelledby="video-model-onboarding-title">
            <div className="studio-model-onboarding-copy">
              <h2 id="video-model-onboarding-title">尚未配置视频模型</h2>
              <p>团团暂不提供免费视频模型，请前往模型管理接入支持视频生成的模型服务后开始创作。</p>
            </div>
            <div className="studio-model-onboarding-actions">
              <button type="button" className="studio-primary" onClick={onOpenSettings}>
                <Settings2 size={16} aria-hidden="true" />配置视频模型
              </button>
              <details>
                <summary>模型接入说明和配置教程</summary>
                <ol>
                  <li>进入模型管理，添加视频模型服务商或兼容异步接口并填写 API Key。</li>
                  <li>测试连接，选择支持文生视频 / 图生视频的模型（如 Sora / Veo / 可灵 / Wan）。</li>
                  <li>返回视频创作工作台，即可按模型能力选择首尾帧、画幅与音频参数。</li>
                </ol>
              </details>
            </div>
          </section>
        )}

        {hasConfiguredModels && serviceStatusMessage && (
          <div className="video-service-banner" role="status">
            <Info size={16} aria-hidden="true" />
            <span>{serviceStatusMessage}</span>
          </div>
        )}

        {historyError && <p className="studio-error" role="alert">无法读取视频记录：{historyError}</p>}

        {!historyLoading && !historyError && tasks.length === 0 && (hasConfiguredModels || hasFilter) && (
          <div className="studio-empty">
            <Video size={28} aria-hidden="true" />
            <h2>{hasFilter ? "没有匹配的视频任务" : "还没有视频创作记录"}</h2>
            <p>{hasFilter ? "换个关键词，或调整模式与任务状态筛选。" : "写下画面描述与镜头运动，或从一个示例整理草稿。"}</p>
            <div className="studio-actions">
              {hasFilter ? (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setModeFilter("");
                    setStatusFilter("");
                  }}
                >
                  清除筛选
                </button>
              ) : (
                VIDEO_PROMPT_EXAMPLES.map(example => (
                  <button
                    key={example.label}
                    type="button"
                    onClick={() => fillExample(example.label, example.prompt, example.mode)}
                  >
                    {example.label}
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {tasks.length > 0 && (
          <div className="studio-grid video-grid" data-layout={galleryLayout}>
            {tasks.map(task => {
              const inProgress = task.status === "queued" || task.status === "running";
              const isFailedLike = task.status === "failed" || task.status === "cancelled";
              const isSelected = selectedIds.has(task.id);
              return (
                <article
                  className={`studio-card video-card is-${task.status}${isSelected ? " is-batch-selected" : ""}`}
                  key={task.id}
                >
                  <button
                    type="button"
                    className="studio-card-cover video-card-cover"
                    data-aspect={galleryLayout === "natural" ? task.aspectRatio : undefined}
                    aria-label={batchMode ? `${isSelected ? "取消选择" : "选择"} ${task.prompt}` : `查看 ${task.prompt}`}
                    aria-pressed={batchMode ? isSelected : undefined}
                    onClick={() => (batchMode ? toggleTaskSelected(task.id) : setFocusedTaskId(task.id))}
                  >
                    {inProgress ? (
                      <div className="video-card-progress-stage">
                        <span className="studio-dot-matrix" aria-hidden="true" />
                        <div className="video-card-progress-info">
                          <strong>{VIDEO_STATUS_TEXT[task.status]} · {task.progress}%</strong>
                          <span>已耗时 {formatTimecode(task.elapsedSec)}</span>
                          <div className="video-progress-track" aria-hidden="true">
                            <span style={{ width: `${task.progress}%` }} />
                          </div>
                        </div>
                      </div>
                    ) : task.status === "done" ? (
                      <VideoCardPreview
                        task={task}
                        loadThumbnail={api.thumbnail}
                        loadVideo={api.videoFile}
                        galleryLayout={galleryLayout}
                      />
                    ) : (
                      <span className="studio-placeholder video-card-placeholder">
                        <Film aria-hidden="true" />
                        <span>{VIDEO_STATUS_TEXT[task.status]}</span>
                        {task.error && <small className="video-card-error-brief">{task.error}</small>}
                      </span>
                    )}

                    <span className="video-card-corner-top">
                      {task.status !== "done" ? (
                        <span className={`studio-state ${task.status}`}>{VIDEO_STATUS_TEXT[task.status]}</span>
                      ) : <span />}
                      <span className="video-card-top-badges">
                        {batchMode ? (
                          <span className={`video-batch-check${isSelected ? " is-checked" : ""}`}>
                            {isSelected ? <CheckSquare size={14} aria-hidden="true" /> : <Square size={14} aria-hidden="true" />}
                          </span>
                        ) : (
                          <>
                            {task.parentTaskId && <span className="video-chip-badge">续拍</span>}
                            {task.archived && <span className="video-chip-badge">已归档</span>}
                          </>
                        )}
                      </span>
                    </span>

                    {task.status === "done" && (
                      <span className="video-card-corner-bottom">
                        <span className="video-chip-badge">
                          {task.withAudio ? <Volume2 size={11} aria-hidden="true" /> : <VolumeX size={11} aria-hidden="true" />}
                          {formatTimecode(task.durationSec)}
                        </span>
                      </span>
                    )}
                  </button>

                  <div className="studio-card-body video-card-body">
                    <strong title={task.prompt}>{task.prompt}</strong>
                    <div className="video-card-meta">
                      <span>{task.modelName} · {VIDEO_MODE_TEXT[task.mode]} · {task.aspectRatio}</span>
                      {!batchMode && inProgress && (
                        <span className="video-card-inline-actions">
                          <button type="button" onClick={() => watchTaskProgress(task)}>
                            <BellRing size={12} aria-hidden="true" />关注进度
                          </button>
                          <button type="button" onClick={() => void cancelTask(task.id)}>
                            <XCircle size={12} aria-hidden="true" />取消
                          </button>
                        </span>
                      )}
                      {!batchMode && task.status === "uncertain" && (
                        <button type="button" className="video-card-inline-btn" onClick={() => void verifyUncertainTask(task.id)}>
                          <RefreshCw size={12} aria-hidden="true" />查询状态
                        </button>
                      )}
                      {!batchMode && isFailedLike && (
                        <button type="button" className="video-card-inline-btn" onClick={() => reuseTask(task)}>
                          <RotateCcw size={12} aria-hidden="true" />复用重试
                        </button>
                      )}
                      {!batchMode && task.status === "done" && (
                        <span className="video-card-inline-actions video-card-hover-actions">
                          <button type="button" onClick={() => reuseTask(task)}>
                            复用
                          </button>
                          <button type="button" onClick={() => void extendFromCard(task)}>
                            续拍
                          </button>
                        </span>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      <footer className="studio-bottom">
        <div className="studio-feedback" aria-live="polite">
          {activeTasks.length > 0 && (
            <span className="video-running-banner">
              <strong>{activeTasks.length} 个视频生成中</strong>（最多同时 {MAX_ACTIVE_TASKS} 个）· 已耗时 {formatTimecode(activeTasks[0].elapsedSec)}
              <button type="button" onClick={() => watchTaskProgress(activeTasks[0])}>关注进度</button>
              <button type="button" onClick={() => setFocusedTaskId(activeTasks[0].id)}>查看详情</button>
            </span>
          )}
          {notice && <span>{notice}</span>}
        </div>

        <form
          className={`studio-composer video-composer${isDragging ? " is-dragging" : ""}`}
          onSubmit={event => void submitGeneration(event)}
          onDragOver={event => {
            event.preventDefault();
            if (hasConfiguredModels) setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
        >
          {pendingDraft && (
            <div className="studio-draft-choice" role="group" aria-label="处理示例草稿">
              <p role="status">当前已有草稿，是否替换为「{pendingDraft.label}」？</p>
              <div className="studio-actions">
                <button type="button" onClick={() => applyDraftImmediately(pendingDraft)}>替换草稿</button>
                <button type="button" onClick={() => setPendingDraft(null)}>保留当前</button>
              </div>
            </div>
          )}

          <div className="video-composer-top">
            <div className="video-composer-top-left">
              <Tabs value={mode} onValueChange={value => handleModeChange(value as VideoMode)}>
                <TabsList className="video-mode-tabs" aria-label="视频生成模式">
                  {(["text_to_video", "image_to_video"] as const).map(item => (
                    <TabsTrigger
                      key={item}
                      value={item}
                      className="video-mode-tab"
                      disabled={!!selectedModel && !selectedModel.modes.includes(item)}
                    >
                      {videoEditing && item === "image_to_video" ? "视频编辑" : VIDEO_MODE_TEXT[item]}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>

              {!videoEditing && parentTaskId && (
                <span className="video-parent-pill">
                  <Link2 size={12} aria-hidden="true" />续拍衔接上一镜头
                  <button
                    type="button"
                    aria-label="取消续拍关联"
                    onClick={() => setParentTaskId(undefined)}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              )}
            </div>

            {selectedModel ? (
              <div className="studio-model-picker video-model-picker">
                <label>
                  模型
                  <select
                    aria-label="视频模型"
                    disabled={!enabled}
                    value={selectedModel.id}
                    onChange={event => {
                      setModelId(event.target.value);
                      setBoundaryConfirmed(false);
                      setNotice("");
                    }}
                  >
                    {models.map(item => (
                      <option key={item.id} value={item.id}>{item.name} · {item.serviceName}</option>
                    ))}
                  </select>
                </label>
                <span className="video-model-summary">
                  {selectedModel.summary}
                  {!videoEditing && (selectedModel.source === "default" || selectedModel.source === "inferred" || selectedModel.sizeFormat === "auto") && " · 参数未经验证，请核对模型配置"}
                </span>
              </div>
            ) : (
              <span className="video-model-summary">
                {modelsLoading ? "正在读取已配置模型…" : "尚未配置可用视频模型"}
              </span>
            )}
          </div>

          <div className="video-composer-body">
            {videoEditing ? (
              <div className="video-frame-slots">
                <input type="file" ref={videoInputRef} tabIndex={-1} className="video-hidden-input" accept="video/mp4" aria-label="上传参考视频"
                  disabled={!enabled} onChange={event => {
                    void selectReferenceVideo(event.currentTarget.files?.[0]);
                    event.currentTarget.value = "";
                  }} />
                <button type="button" className="video-frame-trigger" disabled={!enabled} onClick={() => videoInputRef.current?.click()}>
                  <Upload size={16} aria-hidden="true" />{referenceVideo ? "更换视频" : "参考视频"}
                </button>
              </div>
            ) : mode === "image_to_video" && (
              <div className="video-frame-slots" aria-label="参考帧">
                <FrameSlotPopover
                  api={api}
                  enabled={enabled}
                  slotLabel="首帧"
                  frame={firstFrame}
                  disabled={!enabled}
                  onSelect={frame => {
                    setFirstFrame(frame);
                    setBoundaryConfirmed(false);
                  }}
                  onClear={() => {
                    setFirstFrame(undefined);
                    setParentTaskId(undefined);
                    setBoundaryConfirmed(false);
                  }}
                  onCrop={firstFrame ? () => setCroppingFirstFrame(true) : undefined}
                />
                {(!selectedModel || selectedModel.supportsEndFrame) && (
                  <>
                    <button
                      type="button"
                      className="video-frame-swap"
                      title="互换首尾帧"
                      aria-label="互换首尾帧"
                      disabled={!firstFrame && !lastFrame}
                      onClick={() => {
                        setFirstFrame(lastFrame);
                        setLastFrame(firstFrame);
                      }}
                    >
                      <ArrowLeftRight size={13} aria-hidden="true" />
                    </button>
                    <FrameSlotPopover
                      api={api}
                      enabled={enabled}
                      slotLabel="尾帧"
                      frame={lastFrame}
                      disabled={!enabled}
                      onSelect={frame => {
                        setLastFrame(frame);
                        setBoundaryConfirmed(false);
                      }}
                      onClear={() => setLastFrame(undefined)}
                    />
                  </>
                )}
              </div>
            )}

            <div className="video-prompt-column">
              <textarea
                id="video-prompt"
                ref={promptInputRef}
                aria-label="视频画面描述"
                maxLength={4000}
                rows={2}
                value={prompt}
                onPaste={handlePaste}
                onChange={event => {
                  setPrompt(event.target.value);
                  if (promptBeforeEnhance !== null) setPromptBeforeEnhance(null);
                }}
                placeholder={
                  videoEditing ? "描述希望对参考视频做的修改…" : mode === "image_to_video"
                    ? "描述图片如何动起来，也可以直接粘贴截图…"
                    : "描述画面主体、动作与镜头运动（也可直接粘贴截图切换图生视频）…"
                }
                onKeyDown={event => {
                  if (!event.nativeEvent.isComposing && event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
              />

              <div className="video-prompt-assist">
                <div className="video-motion-chips" role="group" aria-label="快捷运镜词与风格预设">
                  <Popover.Root>
                    <Popover.Trigger
                      render={
                        <button
                          type="button"
                          className={`video-style-trigger${stylePreset !== "none" ? " is-active" : ""}`}
                          aria-label="选择视频风格预设"
                        />
                      }
                    >
                      <Palette size={11} aria-hidden="true" />
                      {stylePreset === "none" ? "风格预设" : `风格 · ${activeStyleInfo.label}`}
                    </Popover.Trigger>
                    <PopoverContent className="video-popover video-style-popover" side="top" align="start" sideOffset={8}>
                      <strong>场景与风格预设</strong>
                      <div className="video-style-list" role="radiogroup" aria-label="视频风格预设">
                        {VIDEO_STYLE_PRESETS.map(item => (
                          <button
                            key={item.id}
                            type="button"
                            role="radio"
                            aria-checked={stylePreset === item.id}
                            className={stylePreset === item.id ? "is-selected" : undefined}
                            onClick={() => setStylePreset(item.id)}
                          >
                            <span>{item.label}</span>
                            <small>{item.description}</small>
                          </button>
                        ))}
                      </div>
                    </PopoverContent>
                  </Popover.Root>

                  {CAMERA_MOTION_CHIPS.map(chip => {
                    const active = prompt.includes(chip);
                    return (
                      <button
                        key={chip}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setPrompt(prev => toggleMotionChipInText(prev, chip));
                          if (promptBeforeEnhance !== null) setPromptBeforeEnhance(null);
                          promptInputRef.current?.focus();
                        }}
                      >
                        <Sparkles size={11} aria-hidden="true" />{chip}
                      </button>
                    );
                  })}
                </div>

                <div className="video-enhance-actions">
                  {promptBeforeEnhance !== null && (
                    <button
                      type="button"
                      className="video-enhance-btn"
                      onClick={handleUndoEnhance}
                    >
                      <Undo2 size={12} aria-hidden="true" />撤销润色
                    </button>
                  )}
                  <div className="video-enhance-split">
                    <button
                      type="button"
                      className="video-enhance-btn"
                      onClick={() => handleEnhancePrompt(enhanceMode)}
                    >
                      <Wand2 size={12} aria-hidden="true" />AI 润色
                    </button>
                    <Popover.Root>
                      <Popover.Trigger
                        render={
                          <button
                            type="button"
                            className="video-enhance-btn video-enhance-menu-btn"
                            aria-label="选择润色方向"
                            title="选择润色方向"
                          />
                        }
                      >
                        <ChevronDown size={12} aria-hidden="true" />
                      </Popover.Trigger>
                      <PopoverContent className="video-popover video-enhance-popover" side="top" align="end" sideOffset={8}>
                        <strong>选择润色方向</strong>
                        <div className="video-style-list">
                          {VIDEO_ENHANCE_MODES.map(item => (
                            <button
                              key={item.id}
                              type="button"
                              className={enhanceMode === item.id ? "is-selected" : undefined}
                              onClick={() => handleEnhancePrompt(item.id)}
                            >
                              <span>
                                {item.label}
                                {item.audioRecommended && selectedModel?.supportsAudio && withAudio ? "（推荐）" : ""}
                              </span>
                              <small>{item.hint}</small>
                            </button>
                          ))}
                        </div>
                      </PopoverContent>
                    </Popover.Root>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {videoEditing && (
            <div className="video-composer-hint" role="status">
              <span>{referenceVideo ? `${referenceVideo.name} · ` : "MP4 · 最多 32 MiB、10 秒，宽高各 720–3840 像素。"}画幅和时长跟随源视频。</span>
              {referenceVideo && <button type="button" className="video-inline-btn" onClick={() => void selectReferenceVideo()}>移除参考视频</button>}
            </div>
          )}
          {showAspectSuggestion && suggestedAspect && (
            <div className="video-composer-hint" role="status">
              <span>
                检测到参考图偏{suggestedAspect === "9:16" ? "竖屏" : suggestedAspect === "16:9" ? "横屏" : "方形"}，建议画幅切换为 {suggestedAspect} 或裁剪构图
              </span>
              <div className="video-hint-actions">
                <button type="button" className="video-inline-btn" onClick={() => setCroppingFirstFrame(true)}>
                  <Crop size={12} aria-hidden="true" />裁剪构图
                </button>
                <button type="button" className="video-inline-btn" onClick={() => setAspectRatio(suggestedAspect)}>
                  切换为 {suggestedAspect}
                </button>
              </div>
            </div>
          )}

          {needsBoundaryCheck && selectedModel && (
            <label className="video-boundary-confirmation">
              <input
                type="checkbox"
                checked={boundaryConfirmed}
                onChange={event => setBoundaryConfirmed(event.target.checked)}
              />
              我同意将{videoEditing ? "参考视频" : "参考图"}发送到「{selectedModel.serviceName}」用于此次视频生成。
            </label>
          )}

          <div className="studio-controls">
            {!videoEditing && <div className="studio-parameters video-desktop-params">
              {followsFirstFrame ? <span className="studio-muted">画幅跟随首帧</span> : <div className="video-param-pills" role="group" aria-label="视频画幅">
                {availableRatios.map(ratio => (
                  <button
                    key={ratio}
                    type="button"
                    aria-pressed={aspectRatio === ratio}
                    onClick={() => setAspectRatio(ratio)}
                  >
                    <span className="video-ratio-box" data-ratio={ratio} aria-hidden="true" />
                    {ratio}
                  </button>
                ))}
              </div>}

              <div className="video-param-pills" role="group" aria-label="视频时长">
                {availableDurations.map(sec => (
                  <button
                    key={sec}
                    type="button"
                    aria-pressed={durationSec === sec}
                    onClick={() => setDurationSec(sec)}
                  >
                    {sec}s
                  </button>
                ))}
              </div>

              {selectedModel?.supportsAudio && (
                <label className="video-audio-toggle">
                  <span>原生音频</span>
                  <Switch.Root
                    className="video-switch"
                    aria-label="原生音频"
                    checked={withAudio}
                    onCheckedChange={setWithAudio}
                  >
                    <Switch.Thumb className="video-switch-thumb" />
                  </Switch.Root>
                </label>
              )}

              <Popover.Root>
                <Popover.Trigger
                  render={
                    <button
                      type="button"
                      className={`video-advanced-btn${hasAdvancedParams ? " has-custom" : ""}`}
                    />
                  }
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />更多参数
                </Popover.Trigger>
                <PopoverContent className="video-popover video-advanced-popover" side="top" align="start" sideOffset={8}>
                  <strong>高级生成参数</strong>
                  <label>
                    分辨率
                    <select
                      aria-label="视频分辨率"
                      value={resolution}
                      onChange={event => setResolution(event.target.value as VideoResolution)}
                    >
                      {availableResolutions.map(res => (
                        <option key={res} value={res}>{res}</option>
                      ))}
                    </select>
                  </label>

                  {selectedModel?.supportsMotionLevel && (
                    <label>
                      运动强度
                      <select
                        aria-label="运动强度"
                        value={motionLevel}
                        onChange={event => setMotionLevel(event.target.value as VideoMotionLevel)}
                      >
                        {(Object.entries(VIDEO_MOTION_TEXT) as [VideoMotionLevel, string][]).map(([key, label]) => (
                          <option key={key} value={key}>{label}</option>
                        ))}
                      </select>
                    </label>
                  )}

                  <label>
                    反向提示词
                    <input
                      type="text"
                      aria-label="反向提示词"
                      placeholder="例如：画面模糊、水印、闪烁"
                      value={negativePrompt}
                      onChange={event => setNegativePrompt(event.target.value)}
                    />
                  </label>

                  <label>
                    随机种子 (Seed)
                    <input
                      type="text"
                      aria-label="随机种子"
                      placeholder="留空则随机生成"
                      value={seed}
                      onChange={event => setSeed(event.target.value)}
                    />
                  </label>
                </PopoverContent>
              </Popover.Root>
            </div>}

            {!videoEditing && <button
              type="button"
              className="video-mobile-param-trigger"
              aria-label="调整视频参数"
              aria-haspopup="dialog"
              aria-expanded={mobileSheetOpen}
              onClick={() => setMobileSheetOpen(true)}
            >
              <span>
                {selectedModel?.name ?? "未选模型"} · {followsFirstFrame ? "画幅跟随首帧" : aspectRatio} · {durationSec}s · {resolution}
                {selectedModel?.supportsAudio ? (withAudio ? " · 有声" : " · 静音") : ""}
              </span>
              <SlidersHorizontal size={13} aria-hidden="true" />
            </button>}

            <div className="video-submit-group">
              {!videoEditing && <span
                className={`video-estimate${costInfo.isHighCost ? " is-high-cost" : ""}`}
                title={costInfo.isHighCost ? "当前为高规格长时长配置，预计费用较高" : undefined}
              >
                {resolution} · {estLabel} · {costInfo.text}
              </span>}
              <button
                className="studio-primary"
                type="submit"
                disabled={!canSubmit}
                title={
                  !executionReady
                    ? serviceStatusMessage || "视频生成尚未就绪"
                    : atConcurrencyLimit
                      ? `最多同时进行 ${MAX_ACTIVE_TASKS} 个视频任务`
                      : missingReference
                        ? videoEditing ? "请先选择参考视频" : "图生视频请先选择首帧图片"
                        : needsBoundaryCheck && !boundaryConfirmed
                          ? "请先确认向外部模型发送参考素材"
                          : undefined
                }
              >
                <ArrowUp size={16} aria-hidden="true" />
                {submitting ? "正在提交…" : atConcurrencyLimit ? "并发已达上限" : "生成视频"}
              </button>
            </div>
          </div>
        </form>
      </footer>

      <Dialog open={!videoEditing && mobileSheetOpen} onOpenChange={setMobileSheetOpen}>
        <DialogContent className="video-mobile-sheet" backdropClassName="action-dialog-backdrop">
          <div className="video-mobile-sheet-head">
            <DialogTitle>视频生成参数</DialogTitle>
            <DialogClose render={<button type="button" className="video-inline-btn" />}>完成</DialogClose>
          </div>
          <div className="video-mobile-sheet-body">
            {!followsFirstFrame && <div className="video-sheet-options">
              <span>画幅比例</span>
              <div className="video-param-pills" role="group" aria-label="移动端视频画幅">
                {availableRatios.map(ratio => (
                  <button
                    key={ratio}
                    type="button"
                    aria-pressed={aspectRatio === ratio}
                    onClick={() => setAspectRatio(ratio)}
                  >
                    {ratio}
                  </button>
                ))}
              </div>
            </div>}
            <div className="video-sheet-options">
              <span>视频时长</span>
              <div className="video-param-pills" role="group" aria-label="移动端视频时长">
                {availableDurations.map(sec => (
                  <button
                    key={sec}
                    type="button"
                    aria-pressed={durationSec === sec}
                    onClick={() => setDurationSec(sec)}
                  >
                    {sec}s
                  </button>
                ))}
              </div>
            </div>
            {selectedModel?.supportsAudio && (
              <div className="video-mobile-sheet-row">
                <span>原生音频</span>
                <Switch.Root
                  className="video-switch"
                  aria-label="移动端原生音频"
                  checked={withAudio}
                  onCheckedChange={setWithAudio}
                >
                  <Switch.Thumb className="video-switch-thumb" />
                </Switch.Root>
              </div>
            )}
            <label>
              <span>分辨率</span>
              <select
                aria-label="移动端视频分辨率"
                value={resolution}
                onChange={event => setResolution(event.target.value as VideoResolution)}
              >
                {availableResolutions.map(res => (
                  <option key={res} value={res}>{res}</option>
                ))}
              </select>
            </label>
            {selectedModel?.supportsMotionLevel && (
              <label>
                <span>运动强度</span>
                <select
                  aria-label="移动端运动强度"
                  value={motionLevel}
                  onChange={event => setMotionLevel(event.target.value as VideoMotionLevel)}
                >
                  {(Object.entries(VIDEO_MOTION_TEXT) as [VideoMotionLevel, string][]).map(([key, label]) => (
                    <option key={key} value={key}>{label}</option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <span>反向提示词</span>
              <input
                type="text"
                aria-label="移动端反向提示词"
                placeholder="例如：画面模糊、水印"
                value={negativePrompt}
                onChange={event => setNegativePrompt(event.target.value)}
              />
            </label>
            <label>
              <span>随机种子 (Seed)</span>
              <input
                type="text"
                aria-label="移动端随机种子"
                placeholder="留空则随机生成"
                value={seed}
                onChange={event => setSeed(event.target.value)}
              />
            </label>
          </div>
        </DialogContent>
      </Dialog>

      {croppingFirstFrame && firstFrame && (
        <VideoFrameCropDialog
          frame={firstFrame}
          targetAspectRatio={aspectRatio}
          onApply={cropped => {
            setFirstFrame(cropped);
            setCroppingFirstFrame(false);
            setBoundaryConfirmed(false);
            setNotice(`已应用首帧裁剪构图（${aspectRatio}）。`);
          }}
          onClose={() => setCroppingFirstFrame(false)}
        />
      )}

      {focusedTask && (
        <VideoTaskDetail
          api={api}
          task={focusedTask}
          hasParentTask={Boolean(focusedTask.parentTaskId && tasks.some(item => item.id === focusedTask.parentTaskId))}
          onSelectTask={id => setFocusedTaskId(id)}
          onClose={() => setFocusedTaskId(null)}
          onReuse={reuseTask}
          onExtendFromTail={extendFromTail}
          onArchive={async taskId => {
            await api.archive(taskId);
            setTasks(prev => prev.map(item => (item.id === taskId ? { ...item, archived: true } : item)));
          }}
          onCancel={cancelTask}
          onVerifyUncertain={verifyUncertainTask}
          onDelete={async taskId => {
            await api.remove(taskId);
            setFocusedTaskId(null);
            setTasks(prev => prev.filter(item => item.id !== taskId));
            setNotice("已删除视频记录。");
          }}
          onOpenWorks={onOpenWorks}
        />
      )}
    </section>
  );
}
