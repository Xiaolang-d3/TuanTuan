import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent } from "react";
import {
  Activity,
  Archive,
  BellRing,
  CheckSquare,
  Clapperboard,
  Crop,
  Ellipsis,
  Film,
  GalleryHorizontalEnd,
  History,
  ImagePlus,
  Plus,
  Info,
  LayoutGrid,
  Link2,
  ListFilter,
  Proportions,
  RefreshCw,
  RotateCcw,
  Settings2,
  Square,
  Trash2,
  Upload,
  Video,
  X,
  XCircle,
} from "lucide-react";
import { ApiError } from "../../api/client";
import { VideoOmniFiles } from "./VideoOmniFiles";
import { readStorageItem, removeStorageItem, writeStorageItem } from "../../storage";
import { ActionButton } from "../../components/ui/ActionButton";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "../../components/ui/Dialog";
import { Feedback } from "../../components/ui/Feedback";
import { Popover, PopoverContent } from "../../components/ui/Popover";
import { StatusBadge } from "../../components/ui/StatusBadge";
import { Switch } from "../../components/ui/Switch";
import { useStudioBlob } from "./StudioMedia";
import { VideoFrameCropDialog } from "./VideoFrameCropDialog";
import { VideoCardPreview } from "./VideoStagePlayer";
import { VideoTaskDetail } from "./VideoTaskDetail";
import {
  aspectRatioFromDimensions,
  VIDEO_FRAME_SIZES,
  defaultVideoResolution,
  failureHint,
  formatCreatedAt,
  formatTimecode,
  modelOptionLabel,
  taskModelLabel,
  VIDEO_MODE_TEXT,
  VIDEO_STATUS_TEXT,
  videoTaskStatus,
  VIDEO_STYLE_PRESETS,
  videoFailureMessage,
  type VideoAspectRatio,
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
import { VideoScreen } from "./VideoScreen";
import "./VideoUltra.css";
import "./VideoCreate.css";
import { VideoComposer15, type VideoDraft15 } from "./VideoComposer15";
import { VideoResults15 } from "./VideoResults15";
import { VideoCreate, inspirations } from "./VideoCreate";

type GalleryLayout = "grid" | "natural";
type ModeFilter = VideoMode | "";
type StatusFilter = VideoStatus | "";

const MAX_ACTIVE_TASKS = 2;
const PROGRESS_RING_LENGTH = 2 * Math.PI * 19;
const POLL_INTERVAL_MS = 3000;
const OMNI_TYPES = ["image/jpeg", "image/png", "image/webp", "video/mp4", "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav"];

type PersistedVideoDraft = {
  versionIds?: string[];
  comparisonIds?: string[];
  camera?: string;
  count?: number;
  reselect?: boolean;
  missingMedia?: string;
  omni?: boolean;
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
  if (!frame || frame.url.startsWith("blob:") || frame.url.startsWith("data:")) return undefined;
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
    return true;
  } catch {
    return false;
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

async function readReferenceFile(file: File) {
  const type = file.type === "audio/x-wav" ? "audio/wav" : file.type === "audio/mp3" ? "audio/mpeg" : file.type;
  const url = await blobToDataUrl(type === file.type ? file : file.slice(0, file.size, type));
  if (type !== "video/mp4") return url;
  const video = document.createElement("video");
  video.preload = "metadata";
  await new Promise<void>((resolve, reject) => {
    video.onloadedmetadata = () => resolve();
    video.onerror = () => reject(new Error(`无法读取参考视频「${file.name}」。`));
    video.src = url;
  });
  if (!(video.duration > 0 && video.duration <= 10)) throw new Error("参考视频时长须在 10 秒以内。");
  const { videoWidth, videoHeight } = video;
  if ([videoWidth, videoHeight].some(size => size < 720 || size > 3840)) throw new Error("参考视频宽高须各为 720–3840 像素。");
  if (videoWidth * videoHeight > 4096 * 2160) throw new Error(`「${file.name}」总像素不能超过 4K。`);
  return url;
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

  const [dragging, setDragging] = useState(false);
  const [dimensions, setDimensions] = useState("");
  async function uploadFrame(file: File) {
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
    <div className={dragging ? "video-frame-slot is-dragging" : "video-frame-slot"}
      onDragOver={event => { event.preventDefault(); setDragging(true); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={event => {
        // 阻止尾帧文件继续冒泡到工作区的首帧投放入口。
        event.preventDefault(); event.stopPropagation(); setDragging(false);
        const file = Array.from(event.dataTransfer.files).find(item => item.type.startsWith("image/"));
        if (file && !disabled) void uploadFrame(file);
      }}>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="video-hidden-input"
        aria-label={`上传${slotLabel}图片`}
        onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void uploadFrame(file);
        }}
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
              <span>{slotLabel}</span><small>{slotLabel === "首帧" ? "起始画面" : "结束画面 · 可选"}</small>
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
      {frame && <Dialog onOpenChange={shown => { if (!shown) setDimensions(""); }}>
        <DialogTrigger className="framePreview15" aria-label={`预览${slotLabel}`}>预览</DialogTrigger>
        <DialogContent className="action-dialog omni-dialog" backdropClassName="action-dialog-backdrop">
          <div className="action-dialog-heading">
            <DialogTitle>{slotLabel}预览</DialogTitle>
            <DialogClose className="action-dialog-close" aria-label="关闭预览"><X size={18} /></DialogClose>
          </div>
          <img src={frame.url} alt={frame.label} onLoad={({ currentTarget }) => {
            // 上传时可能只拿到估算尺寸，预览以解码后的图片为准。
            const { naturalWidth, naturalHeight } = currentTarget;
            setDimensions(`${naturalWidth} × ${naturalHeight} 像素 · ${(naturalWidth / naturalHeight).toFixed(2)}:1`);
          }} onError={() => setDimensions("图片读取失败")} />
          <p>{frame.label} · {dimensions || "正在读取尺寸…"}</p>
        </DialogContent>
      </Dialog>}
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
  initialView?: "create" | "studio";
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
export function VideoWorkspace({ api, enabled, accountKey, initialTaskId, onOpenSettings, onOpenWorks, initialView }: VideoWorkspaceProps) {
  const feedback = useContext(Feedback);
  const storageKey = `tuantuan:video-studio:draft:${accountKey ?? "default"}`;
  const [initialDraft] = useState<Partial<PersistedVideoDraft>>(() => readStoredVideoDraft(storageKey));

  const [creating, setCreating] = useState(initialView === "create");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [versionIds, setVersions] = useState(initialDraft.versionIds ?? []);
  const [comparisonIds, setComparison] = useState(initialDraft.comparisonIds);
  const [camera, setCamera] = useState(initialDraft.camera ?? "");
  const [count, setCount] = useState(initialDraft.count === 2 ? 2 : 1);
  const [saved, setSaved] = useState(true);
  // danger 用于删除服务器数据，确认按钮使用危险样式和自定义文案。
  const [confirmAction, setConfirmAction] = useState<{ title: string; apply: () => void; confirm?: string; danger?: boolean }>();
  const [undoFrames, setUndoFrames] = useState<{ message: string; first?: VideoFrameRef; last?: VideoFrameRef }>();
  const [models, setModels] = useState<VideoModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState("");
  const [preview, setPreview] = useState<VideoModelPreview | null>(null);
  const [serviceReady, setServiceReady] = useState(true);

  const [cinema, setCinema] = useState(false);
  const [library, setLibrary] = useState(false);
  const [shotId, setShotId] = useState("");
  const [galleryLayout, setGalleryLayout] = useState<GalleryLayout>("grid");
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [trackedTasks, setTasks] = useState<VideoTask[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);

  const [query, setQuery] = useState("");
  const [modeFilter, setModeFilter] = useState<ModeFilter>("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("");

  // 审片页筛选仅影响画廊，进行中的任务继续占用名额并查询状态。
  const tasks = useMemo(() => trackedTasks.filter(task => (!modeFilter || modeFilter === task.mode)
    && (!statusFilter || statusFilter === task.status)
    && (!query.trim() || `${task.prompt} ${task.modelName} ${taskModelLabel(task)}`.toLowerCase().includes(query.trim().toLowerCase()))),
  [trackedTasks, modeFilter, statusFilter, query]);
  const [mode, setMode] = useState<VideoMode>(() => initialDraft.mode ?? "text_to_video");
  const [modelId, setModelId] = useState<string>(() => initialDraft.modelId ?? "");
  const [prompt, setPrompt] = useState(() => initialDraft.prompt ?? "");
  const [stylePreset, setStylePreset] = useState<VideoStylePreset>(() => initialDraft.stylePreset ?? "none");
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
  const omniInput = useRef<HTMLInputElement>(null);
  // 切换参考方式只改变本次要发送的素材，保留另一组文件与撤销记录。
  const [mixedReference, setMixedReference] = useState(Boolean(initialDraft.omni));
  const [omniFiles, setOmniFiles] = useState<File[]>([]);
  const [missingMedia, setMissingMedia] = useState(initialDraft.missingMedia ?? (initialDraft.reselect ? "本地素材" : ""));
  const temporaryMedia = [
    firstFrame && !serializeFrameForStorage(firstFrame) && "首帧",
    lastFrame && !serializeFrameForStorage(lastFrame) && "尾帧",
    referenceVideo && "参考视频 1 段",
    ...["image", "video", "audio"].map((kind, index) => {
      const total = omniFiles.filter(file => file.type.startsWith(`${kind}/`)).length;
      return total > 0 && `${["图片", "视频", "音频"][index]} ${total}${index ? " 段" : " 张"}`;
    }),
  ].filter(Boolean).join("、");
  const [omniError, setOmniError] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const sending = useRef(false);
  const receiptKey = `${storageKey}:pending`;
  const [unconfirmed, setUnconfirmed] = useState(() => (readStorageItem(receiptKey, "sessionStorage") || "").split(",").filter(Boolean));
  const checking = useRef(new Set<string>());
  function forgetReceipt(id: string) {
    setUnconfirmed(prev => prev.filter(item => item !== id));
  }
  useEffect(() => {
    if (!submitting) writeStorageItem(receiptKey, unconfirmed.join(","), "sessionStorage");
  }, [receiptKey, submitting, unconfirmed]);
  const [notice, setNotice] = useState("");
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [croppingFirstFrame, setCroppingFirstFrame] = useState(false);
  const [trayOpen, setTrayOpen] = useState(false);
  const notifyKey = `tuantuan:video-studio:notify:${accountKey ?? "default"}`;
  const [notifyOnDone, setNotifyOnDone] = useState(
    () => typeof Notification !== "undefined" && Notification.permission === "granted" && readStorageItem(notifyKey) === "1",
  );
  const [hiddenResult, setHiddenResult] = useState<VideoStatus | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);

  const watchedIdsRef = useRef<Set<string>>(new Set());

  const selectedModel = useMemo<VideoModelOption | null>(() => {
    if (models.length === 0) return null;
    return models.find(item => item.id === modelId) ?? models[0];
  }, [modelId, models]);

  const videoEditing = Boolean(selectedModel?.supportsReferenceVideo);
  const canUseOmni = mode === "image_to_video" && selectedModel?.supportsOmni;
  const omni = Boolean(canUseOmni && mixedReference);
  const usesFrames = mode === "image_to_video" && !omni && !videoEditing;
  const followsFirstFrame = usesFrames && (selectedModel?.followsFirstFrame || (selectedModel?.fixedParameters && selectedModel.name.toLowerCase() === "kling-v2-6"));

  // 切换模型作废尚在读取的文件和上传同意，已读文件留在本页。
  useEffect(() => {
    setBoundaryConfirmed(false);
    return () => { videoSelection.current += 1; };
  }, [accountKey, selectedModel?.id, selectedModel?.gatewayConnection, selectedModel?.publicMediaUpload, selectedModel?.requiresFastAITokenGateway, selectedModel?.serviceName]);

  useEffect(() => {
    if (!modelsLoading && mode === "text_to_video") setMixedReference(false);
    setOmniError("");
  }, [mode, mixedReference, modelsLoading, selectedModel?.id, omniFiles]);

  // 持久化当前草稿与参数到 sessionStorage。
  useEffect(() => {
    setSaved(writeStoredVideoDraft(storageKey, {
      versionIds, comparisonIds, camera, count,
      omni: mixedReference,
      missingMedia: temporaryMedia || missingMedia,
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
    }));
  }, [
    versionIds, comparisonIds, camera, count, temporaryMedia, missingMedia, mixedReference,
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

  // 名称和收藏原先只存在浏览器里，首次打开时迁移到「我的作品」。待迁移的数据先移到单独的键，
  // 本机作品记录只留隐藏标记，创作页随后改写它也不会丢数据。保存成功或作品已不存在时清除，网络失败的下次打开再试。
  useEffect(() => {
    if (!enabled) return;
    const libraryKey = `tuantuan.video.a15.works.${accountKey ?? "default"}`;
    const starsKey = `${storageKey}:stars`;
    const pendingKey = `${storageKey}:work-migration`;
    const read = <T,>(key: string): T | undefined => {
      try {
        return JSON.parse(readStorageItem(key) ?? "null") ?? undefined;
      } catch {
        return undefined;
      }
    };
    const library = read<{ works?: Record<string, { name?: string; star?: boolean; hidden?: boolean }>; selection?: unknown }>(libraryKey);
    const patches = new Map(Object.entries(read<Record<string, { title?: string; starred?: boolean }>>(pendingKey) ?? {}));
    const hidden: Record<string, { hidden: true }> = {};
    for (const [id, meta] of Object.entries(library?.works ?? {})) {
      if (meta.name?.trim()) patches.set(id, { ...patches.get(id), title: meta.name.trim() });
      if (meta.star) patches.set(id, { ...patches.get(id), starred: true });
      if (meta.hidden) hidden[id] = { hidden: true };
    }
    for (const id of (readStorageItem(starsKey) ?? "").split("|").filter(Boolean)) patches.set(id, { ...patches.get(id), starred: true });
    if (library?.works) writeStorageItem(libraryKey, JSON.stringify({ ...library, works: hidden }));
    removeStorageItem(starsKey);
    removeStorageItem(`${storageKey}:main`);
    if (!patches.size) {
      removeStorageItem(pendingKey);
      return;
    }
    writeStorageItem(pendingKey, JSON.stringify(Object.fromEntries(patches)));
    let cancelled = false;
    const entries = [...patches];
    void Promise.allSettled(entries.map(([id, patch]) => api.updateWork(id, patch))).then(results => {
      // 404 表示视频已删除或尚未完成，不会再有对应作品，不再重试。
      const left = entries.filter((_, index) => {
        const result = results[index];
        return result.status === "rejected" && !(result.reason instanceof ApiError && result.reason.status === 404);
      });
      if (left.length) writeStorageItem(pendingKey, JSON.stringify(Object.fromEntries(left)));
      if (!left.length) removeStorageItem(pendingKey);
      if (cancelled) return;
      const saved = new Map(entries.filter((_, index) => results[index].status === "fulfilled"));
      setTasks(prev => prev.map(task => saved.has(task.id) ? { ...task, ...saved.get(task.id) } : task));
    });
    return () => { cancelled = true; };
  }, [api, enabled, accountKey, storageKey]);

  function replaceTask(task: VideoTask) {
    setTasks(prev => prev.map(item => item.id === task.id ? task : item));
  }

  async function toggleStar(task: VideoTask) {
    try {
      await api.updateWork(task.id, { starred: !task.starred });
      replaceTask({ ...task, starred: !task.starred });
    } catch (error) {
      setNotice(`收藏失败：${videoFailureMessage(error)}`);
    }
  }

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
          setModelId((list.find(item => !item.unavailableReason) ?? list[0]).id);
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
          // 历史请求可能晚于提交返回，保留本次新增、尚未出现在列表中的任务。
          setTasks(prev => [
            ...prev.filter(task => !result.items.some(item => item.id === task.id) &&
              ((creating && versionIds.includes(task.id)) || task.status === "queued" || task.status === "running")),
            // 查询、归档或取消可能先于历史请求完成，保留这些更新。
            ...result.items.map(item => prev.find(task => task.id === item.id && !trackedTasks.includes(task)) ?? item),
          ]);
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
        title: `${taskModelLabel(task)} · ${videoTaskStatus(task)}${task.progress ? ` ${task.progress}%` : ""}`,
        type: "loading",
        timeout: 0,
      });
      return;
    }
    watchedIdsRef.current.delete(task.id);
    const isDone = task.status === "done";
    feedback.update(toastId, {
      title: `${taskModelLabel(task)} 视频${videoTaskStatus(task)}`,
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

  // 页面在后台时任务结束：标题加前缀，已授权时再发系统通知。
  const notifyFinished = useCallback((task: VideoTask) => {
    if (!document.hidden || (task.status !== "done" && task.status !== "failed")) return;
    setHiddenResult(task.status);
    if (!notifyOnDone) return;
    try {
      const notification = new Notification(`视频${videoTaskStatus(task)}`, { body: task.prompt });
      notification.onclick = () => {
        window.focus();
        setFocusedTaskId(task.id);
        notification.close();
      };
    } catch {
      // 部分移动端浏览器的 Notification 构造函数不可用，保留标题提示即可。
    }
  }, [notifyOnDone]);

  const activeTasks = useMemo(
    () => trackedTasks.filter(item => item.status === "queued" || item.status === "running"),
    [trackedTasks],
  );
  const activePollSignature = activeTasks.map(item => item.id).join(",");
  async function recoverReceipt(id: string) {
    if (checking.current.has(id)) return;
    checking.current.add(id);
    try {
      const task = await api.task(id);
      setTasks(prev => [task, ...prev.filter(item => item.id !== id)]);
      setVersions(prev => prev.includes(id) ? prev : [...prev, id]);
      forgetReceipt(id);
    } catch (error) {
      setNotice(`暂时无法核实任务：${videoFailureMessage(error)}，请核对服务商记录。`);
    } finally {
      checking.current.delete(id);
    }
  }
  useEffect(() => {
    if (!enabled) return;
    const recover = () => unconfirmed.forEach(id => void recoverReceipt(id));
    window.addEventListener("online", recover);
    return () => window.removeEventListener("online", recover);
  }, [enabled, api, unconfirmed]);
  useEffect(() => {
    if (enabled) unconfirmed.forEach(id => void recoverReceipt(id));
  }, [enabled, api]);
  useEffect(() => {
    for (const id of unconfirmed) {
      if (!tasks.some(task => task.id === id)) continue;
      setVersions(prev => prev.includes(id) ? prev : [...prev, id]);
      forgetReceipt(id);
    }
  }, [tasks, unconfirmed]);

  // 网络异常不改变服务商状态。连续三次失败后仅在联网或手动查询时恢复。
  const [disconnected, setDisconnected] = useState<Record<string, number>>({});
  const retryPoll = useRef<(id: string) => void>(() => {});
  useEffect(() => {
    if (!enabled || !serviceReady || !activePollSignature) return;
    const ids = activePollSignature.split(",");
    const controller = new AbortController();
    // 各任务独立等待上一次查询完成，避免慢请求覆盖后来的结果。
    const pending = new Set<string>();
    const failures = new Map(ids.map(id => [id, disconnected[id] ?? 0]));
    const poll = async (id: string) => {
        if (pending.has(id)) return;
        pending.add(id);
        try {
          const updated = await api.task(id, controller.signal);
          if (controller.signal.aborted) return;
          if (failures.get(id)) {
            failures.delete(id);
            setDisconnected(prev => ({ ...prev, [id]: 0 }));
          }
          setTasks(prev => prev.map(item => (item.id === id && (item.status === "running" || item.status === "queued") ? updated : item)));
          syncToastForTask(updated);
          notifyFinished(updated);
        } catch {
          if (controller.signal.aborted) return;
          const attempts = (failures.get(id) ?? 0) + 1;
          failures.set(id, attempts);
          setDisconnected(prev => ({ ...prev, [id]: attempts }));
        } finally {
          pending.delete(id);
        }
    };
    retryPoll.current = poll;
    const resume = () => ids.filter(id => failures.get(id)).forEach(id => void poll(id));
    window.addEventListener("online", resume);
    const timer = window.setInterval(() => {
      for (const id of ids) if ((failures.get(id) ?? 0) < 3) void poll(id);
    }, POLL_INTERVAL_MS);
    return () => {
      window.removeEventListener("online", resume);
      controller.abort();
      window.clearInterval(timer);
    };
  }, [activePollSignature, api, enabled, notifyFinished, serviceReady, syncToastForTask]);

  useEffect(() => {
    const clearHiddenResult = () => {
      if (!document.hidden) setHiddenResult(null);
    };
    document.addEventListener("visibilitychange", clearHiddenResult);
    return () => document.removeEventListener("visibilitychange", clearHiddenResult);
  }, []);

  const titlePrefix = hiddenResult
    ? (hiddenResult === "done" ? "✓ 视频已完成 · " : "视频生成失败 · ")
    : activeTasks.length > 0 ? `(${activeTasks.length}) 视频生成中 · ` : "";
  // 路由切换会改写标题，只在标题仍是自己加的前缀时才还原。
  useEffect(() => {
    if (!titlePrefix) return;
    const baseTitle = document.title;
    document.title = titlePrefix + baseTitle;
    return () => {
      if (document.title === titlePrefix + baseTitle) document.title = baseTitle;
    };
  }, [titlePrefix]);

  useEffect(() => {
    if (!notice || !feedback) return;
    feedback.add({ type: /失败|无法/.test(notice) ? "error" : "success", title: notice, timeout: 6000 });
    setNotice("");
  }, [feedback, notice]);

  // 草稿恢复、目录刷新、模型切换和历史复用都可能带入当前模型不再支持的参数。
  const initializingDefaults = useRef(initialView === "create" && !Object.keys(initialDraft).length);
  const firstModelLoad = useRef(true);
  const validMode = selectedModel?.modes.includes(mode);
  const availableRatios = (usesFrames ? selectedModel?.imageAspectRatios : undefined)
    ?? selectedModel?.aspectRatios ?? [];
  const validRatio = availableRatios.includes(aspectRatio);
  const validDuration = selectedModel?.durations.includes(durationSec);
  const validResolution = selectedModel?.resolutions.includes(resolution);
  useEffect(() => {
    if (!selectedModel) return;
    if (!validMode) {
      setMode(selectedModel.modes[0]);
      setParentTaskId(undefined);
    }
    if (!validRatio) setAspectRatio(availableRatios[0]);
    if (!validDuration) setDurationSec(selectedModel.durations[0]);
    // 新草稿和不再支持的分辨率都改用模型默认值，与编辑器判断「已调整」用的是同一条规则。
    if (!validResolution || (!initialDraft.resolution && firstModelLoad.current)) {
      setResolution(defaultVideoResolution(selectedModel));
    }
    if (!selectedModel.supportsAudio) setWithAudio(false);
    // 空稿首次匹配模型属于初始化，只有更改已有规格时才需要用户核对。
    if (!initializingDefaults.current && (!validMode || !validRatio || !validDuration || !validResolution)) {
      setNotice(`已根据 ${modelOptionLabel(selectedModel)} 调整不支持的参数，请核对后再生成。`);
    }
    firstModelLoad.current = false;
    initializingDefaults.current = false;
  }, [selectedModel, validMode, validRatio, validDuration, validResolution, availableRatios, initialDraft.resolution]);

  async function toggleNotify(next: boolean) {
    if (next && (await Notification.requestPermission()) !== "granted") {
      setNotice("浏览器未允许通知，请在站点设置中开启后重试。");
      return;
    }
    setNotifyOnDone(next);
    writeStorageItem(notifyKey, next ? "1" : "0");
  }

  function watchTaskProgress(task: VideoTask) {
    watchedIdsRef.current.add(task.id);
    if (!feedback) {
      setNotice(`已开始关注「${taskModelLabel(task)}」进度，完成后可在画廊直接播放。`);
      return;
    }
    feedback.add({
      id: `watch:video:${task.id}`,
      type: "loading",
      timeout: 0,
      title: `${taskModelLabel(task)} · ${videoTaskStatus(task)}${task.progress ? ` ${task.progress}%` : ""}`,
    });
  }

  function cancelTask(taskId: string) {
    setConfirmAction({ title: "停止跟踪此任务？服务商可能继续生成并计费，不保证退款。", apply: () => void stopTracking(taskId) });
  }

  async function stopTracking(taskId: string) {
    try {
      const updated = await api.cancel(taskId);
      setTasks(prev => [updated, ...prev.filter(item => item.id !== taskId)]);
      syncToastForTask(updated);
      setNotice(updated.status === "cancelled" && !updated.providerCancelled
        ? "已停止跟踪，服务商可能仍会继续生成并计费，不保证退款。"
        : `任务当前状态：${videoTaskStatus(updated)}`);
    } catch (error) {
      setNotice(`取消失败：${videoFailureMessage(error)}`);
    }
  }

  const verifying = useRef(new Map<string, Promise<void>>());
  function verifyUncertainTask(taskId: string) {
    const ongoing = verifying.current.get(taskId);
    if (ongoing) return ongoing;
    const request = api.task(taskId).then(updated => {
      setTasks(prev => [updated, ...prev.filter(item => item.id !== taskId)]);
      setNotice(`已查询最新状态：${videoTaskStatus(updated)}`);
    }).finally(() => verifying.current.delete(taskId));
    verifying.current.set(taskId, request);
    return request;
  }

  function checkTaskStatus(taskId: string) {
    void verifyUncertainTask(taskId).catch(error => setNotice(`查询失败：${videoFailureMessage(error)}。可再次查询任务状态。`));
  }

  // 审片页不再编辑参数，复用、续拍和截帧都回到创作页继续。画廊筛选会影响本次创作列表，切换时清空。
  function openCreate(focusInput = true) {
    setQuery("");
    setModeFilter("");
    setStatusFilter("");
    setBatchMode(false);
    setLibrary(false);
    setCreating(true);
    if (focusInput) focusDraft();
  }

  const [sourceTask, setSourceTask] = useState<VideoTask>();
  function matchModel(task: VideoTask, extend = false) {
    const candidates = models.filter(item => !item.unavailableReason && (extend
      ? !item.supportsReferenceVideo && item.modes.includes("image_to_video")
      : item.modes.includes(task.mode) && (!task.omniMedia || item.supportsOmni)));
    const original = candidates.filter(item => item.serviceName === task.serviceName && item.name === task.modelName);
    return original.find(item => item.id === task.modelId) ?? original[0]
      ?? candidates.find(item => item.id === task.modelId && item.name === task.modelName)
      ?? candidates.find(item => item.id === selectedModel?.id) ?? candidates[0];
  }
  const changes = sourceTask && selectedModel ? [
    (sourceTask.modelId !== selectedModel.id || sourceTask.modelName !== selectedModel.name || sourceTask.serviceName !== selectedModel.serviceName)
      && `${sourceTask.serviceName} / ${taskModelLabel(sourceTask)} → ${selectedModel.serviceName} / ${modelOptionLabel(selectedModel)}`,
    sourceTask.durationSec !== durationSec && `${sourceTask.durationSec}s → ${durationSec}s`,
    sourceTask.resolution !== resolution && `${sourceTask.resolution} → ${resolution}`,
    sourceTask.aspectRatio !== aspectRatio && `${sourceTask.aspectRatio} → ${aspectRatio}`,
    sourceTask.withAudio !== withAudio && (withAudio ? "开启声音" : "关闭声音"),
    sourceTask.mode !== mode && `${VIDEO_MODE_TEXT[sourceTask.mode]} → ${VIDEO_MODE_TEXT[mode]}`,
    sourceTask.lastFrame && !selectedModel.supportsEndFrame && "不支持尾帧",
    sourceTask.omniMedia && !omni && "未使用混合参考",
  ].filter(Boolean).join(" · ") : "";
  const modelNotice = changes && <small role="status">与原任务不同，请核对模型和计费，可重新选择。{changes}</small>;

  function reuseTask(task: VideoTask) {
    openCreate();
    setSourceTask(task);
    const targetModel = matchModel(task) ?? selectedModel;
    if (targetModel) setModelId(targetModel.id);
    setMode(task.mode);
    setPrompt(task.prompt);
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
    setOmniFiles([]);
    setMissingMedia("");
    setMixedReference(Boolean(task.omniMedia && targetModel?.supportsOmni));
    setFirstFrame(task.firstFrame);
    setLastFrame(task.lastFrame);
    setUndoFrames(undefined);
    setParentTaskId(undefined);
    setBoundaryConfirmed(false);
    setFocusedTaskId(null);
    setNotice(task.omniMedia ? "已填回参数和描述，请重新选择混合参考素材。" : "已将参数与描述填回创作栏，尚未提交生成。");
  }

  function extendFromTail(task: VideoTask, frameUrl: string) {
    const targetModel = matchModel(task, true);
    if (!targetModel) {
      setFocusedTaskId(null);
      setNotice("请先配置支持图生视频的模型再续拍。");
      return;
    }
    setSourceTask(task);
    setModelId(targetModel.id);
    setDurationSec(task.durationSec);
    setResolution(task.resolution);
    setWithAudio(task.withAudio && targetModel.supportsAudio);
    setCamera("");
    setStylePreset("none");
    setCount(1);
    setMixedReference(false);
    setOmniFiles([]);
    setMissingMedia("");
    setUndoFrames(undefined);
    void selectReferenceVideo();
    setMode("image_to_video");
    setFirstFrame({
      id: `tail-${task.id}-${Date.now()}`,
      label: `续拍首帧 · ${taskModelLabel(task)}`,
      url: frameUrl,
      ...VIDEO_FRAME_SIZES[task.aspectRatio],
      source: "captured",
    });
    setLastFrame(undefined);
    openCreate();
    setParentTaskId(task.id);
    setAspectRatio(task.aspectRatio);
    setPrompt(`延续上一镜头的动作与光影，${task.prompt}`);
    setBoundaryConfirmed(false);
    setFocusedTaskId(null);
    setNotice("已截取画面作为续拍首帧，可调整镜头描述后生成。");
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

  async function adoptImageFileAsFirstFrame(file: File, sourceLabel: string) {
    if (selectedModel && !selectedModel.modes.includes("image_to_video")) {
      setNotice(`${selectedModel.name} 不支持图生视频，请切换模型后再添加参考图。`);
      return;
    }
    const dataUrl = await blobToDataUrl(file);
    const dims = await probeImageDimensions(dataUrl);
    setMode("image_to_video");
    setParentTaskId(undefined);
    setUndoFrames(undefined);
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
      const url = await readReferenceFile(file);
      if (selection !== videoSelection.current) return;
      setReferenceVideo({ name: file.name, url });
      setNotice("");
    } catch (error) {
      if (selection === videoSelection.current) setNotice(videoFailureMessage(error));
    }
  }

  function addOmniFiles(added: File[]) {
    if (!added.length) return;
    setBoundaryConfirmed(false);
    const files = [...omniFiles, ...added];
    const unsupported = files.find(file => !OMNI_TYPES.includes(file.type));
    if (unsupported) return setOmniError(`不支持文件「${unsupported.name}」，请选择 JPG、PNG、WebP、MP4、MP3 或 WAV。`);
    if (files.some(file => !file.size)) return setOmniError("不能添加空文件。");
    const images = files.filter(file => file.type.startsWith("image/"));
    const audio = files.filter(file => file.type.startsWith("audio/"));
    if (images.length > 9) return setOmniError("图片不能超过 9 张。");
    if (audio.length > 3) return setOmniError("音频不能超过 3 段。");
    if (files.length - images.length - audio.length > 3) return setOmniError("视频不能超过 3 段。");
    if (images.some(file => file.size > 20 * 1024 * 1024)) return setOmniError("单张图片不能超过 20 MiB。");
    if (audio.some(file => file.size > 10 * 1024 * 1024)) return setOmniError("单段音频不能超过 10 MiB。");
    if (files.reduce((sum, file) => sum + file.size, 0) > 30 * 1024 * 1024) return setOmniError("混合素材合计不能超过 30 MiB。");
    setOmniFiles(files);
  }

  function handleDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    if (omni) return addOmniFiles(Array.from(event.dataTransfer.files));
    if (videoEditing) return void selectReferenceVideo(event.dataTransfer.files[0]);
    const file = Array.from(event.dataTransfer.files).find(item => item.type.startsWith("image/"));
    if (file) void adoptImageFileAsFirstFrame(file, "拖入图片");
  }

  function handlePaste(event: ClipboardEvent<HTMLElement>) {
    if (videoEditing) return;
    const item = Array.from(event.clipboardData?.items ?? []).find(entry => entry.type.startsWith("image/"));
    const file = item?.getAsFile();
    if (!file) return;
    event.preventDefault();
    if (omni) return addOmniFiles([file]);
    void adoptImageFileAsFirstFrame(file, "剪贴板截图");
  }

  const hasConfiguredModels = models.length > 0;
  const executionReady = !selectedModel?.unavailableReason && hasConfiguredModels && serviceReady && preview?.eligible && preview.profile_id === selectedModel?.id;
  const reference = omni ? omniFiles.some(file => !file.type.startsWith("audio/")) : videoEditing ? referenceVideo : firstFrame;
  const sendsMedia = mode === "image_to_video" && !!reference;
  // 同一账号下的模型共享连接授权，连接修订后重新确认。素材上传始终单独判断。
  const gatewayKey = selectedModel?.requiresFastAITokenGateway && selectedModel.gatewayConnection
    ? `tuantuan:video-studio:gateway:${accountKey ?? "default"}:${selectedModel.gatewayConnection}` : undefined;
  const gatewayApproved = Boolean(gatewayKey && readStorageItem(gatewayKey) === "1");
  const needsGatewayApproval = selectedModel?.requiresFastAITokenGateway && !gatewayApproved;
  const needsBoundaryCheck = needsGatewayApproval || (sendsMedia && Boolean(selectedModel?.requiresBoundaryConfirmation));
  const missingReference = mode === "image_to_video" && !reference;
  const endFrameWarning = usesFrames && lastFrame && selectedModel?.endFrameResolution && resolution !== selectedModel.endFrameResolution
    ? `使用尾帧时，请将分辨率切换到 ${selectedModel.endFrameResolution}。` : "";
  const atConcurrencyLimit = activeTasks.length >= MAX_ACTIVE_TASKS;

  const canSubmit = enabled
    && executionReady
    && validMode && validRatio && validDuration && validResolution
    && !submitting && !unconfirmed.length
    && !atConcurrencyLimit
    && !!prompt.trim()
    && !missingReference && !endFrameWarning
    && (!needsBoundaryCheck || boundaryConfirmed);

  useEffect(() => setBoundaryConfirmed(false), [count]);
  const overLimit = activeTasks.length + count > MAX_ACTIVE_TASKS;
  const confirmationHint = needsGatewayApproval ? "请确认视频网关授权" : "请先确认素材发送范围";
  const referenceControls = canUseOmni && <div className="video-omni">
    <div role="group" aria-label="参考方式" className="video-param-pills">
      {[false, true].map(mixed => <button key={String(mixed)} type="button" aria-pressed={omni === mixed}
        onClick={() => {
          if (mixed === omni) return;
          setMixedReference(mixed);
          setBoundaryConfirmed(false);
        }}>{mixed ? "混合参考" : "首尾帧"}</button>)}
    </div>
    {omni && <>
      <input type="file" hidden multiple ref={omniInput} aria-label="上传混合参考素材" accept={OMNI_TYPES.join(",")} onChange={event => {
        addOmniFiles(Array.from(event.currentTarget.files ?? []));
        event.currentTarget.value = "";
      }} />
      <button type="button" disabled={!enabled} onClick={() => omniInput.current?.click()}>
        <Upload size={15} aria-hidden="true" />添加素材
      </button>
      <small>最多 9 张 JPG、PNG 或 WebP，3 段 MP4（每段 ≤ 10 秒，宽高各 720–3840 像素），3 段 MP3 或 WAV，合计 ≤ 30 MiB。至少添加一张图片或一段视频。</small>
      <VideoOmniFiles files={omniFiles} disabled={!enabled || submitting} onChange={files => {
        setOmniFiles(files);
        setBoundaryConfirmed(false);
      }} />
      {omniError && <small role="alert">{omniError}</small>}
    </>}
  </div>;
  const mediaLabel = omni ? "混合参考素材（图片、视频和音频）" : "参考图片";
  const boundaryCheck = needsBoundaryCheck && selectedModel && (
    <label className="video-boundary-confirmation">
      <input type="checkbox" checked={boundaryConfirmed} disabled={submitting} onChange={event => setBoundaryConfirmed(event.target.checked)} />
      {needsGatewayApproval
        ? `允许「${selectedModel.serviceName}」使用已保存的 API Key 向 video.fastaitoken.com 发送提示词，并在此浏览器记住授权。${sendsMedia ? `本次还将上传${mediaLabel}，任何获得公网可访问链接的人都能查看。` : ""}`
        : selectedModel.publicMediaUpload
        ? `我同意将${omni ? mediaLabel : selectedModel.supportsEndFrame && lastFrame ? "首尾帧" : "首帧"}上传至「${selectedModel.serviceName}」用于本次生成。上传后会产生公网可访问的链接，任何获得链接的人都能查看${omni ? "素材" : "图片"}。`
        : `我同意将${videoEditing ? "参考视频" : "参考图"}发送到「${selectedModel.serviceName}」用于此次视频生成。`}
    </label>
  );
  const tag = VIDEO_STYLE_PRESETS.find(item => item.id === stylePreset)?.promptTag;
  const cleanPrompt = tag && !prompt.includes(tag) ? `${prompt.trim()}，${tag}` : prompt.trim();
  const description = camera && !cleanPrompt.includes(camera) ? `${cleanPrompt}，采用${camera}镜头` : cleanPrompt;
  // 文件只按当前页面中的对象或地址比较，不把大文件写入草稿。
  const signature = JSON.stringify([selectedModel?.id, selectedModel?.gatewayConnection, mode, description, aspectRatio,
    durationSec, resolution, selectedModel?.supportsAudio && withAudio, !videoEditing && negativePrompt.trim(),
    !videoEditing && selectedModel?.supportsMotionLevel && motionLevel, !videoEditing && !selectedModel?.publicMediaUpload && seed.trim(),
    usesFrames && parentTaskId]);
  const sources = omni ? omniFiles : videoEditing ? [referenceVideo?.url] : usesFrames
    ? [firstFrame?.url, selectedModel?.supportsEndFrame ? lastFrame?.url : undefined] : [];
  const submissions = useRef(new Map<string, { signature: string; sources: typeof sources }>());
  const latest = tasks.find(task => task.id === versionIds.at(-1));
  // 完成瞬间保留查看操作，避免按下进度按钮后松手却触发再次计费。
  const completed = count === 1 && latest?.status === "done" ? latest : undefined;
  const duplicate = (completed ? [...activeTasks, completed] : activeTasks).find(task => {
    const entry = submissions.current.get(task.id);
    // 刷新后仅文生视频具备可完整核对的参数。混合素材只有数量，不能据此推断内容相同。
    if (!entry) return mode === "text_to_video" && task.mode === mode && task.modelId === selectedModel?.id
      && task.modelName === selectedModel.name && task.prompt === description && task.aspectRatio === aspectRatio
      && task.durationSec === durationSec && task.resolution === resolution && task.withAudio === (selectedModel.supportsAudio && withAudio)
      && (task.negativePrompt ?? "") === negativePrompt.trim() && (task.seed ?? "") === (selectedModel.publicMediaUpload ? "" : seed.trim())
      && (!selectedModel.supportsMotionLevel || (task.motionLevel ?? "normal") === motionLevel);
    return entry.signature === signature && entry.sources.length === sources.length && sources.every((value, i) => value === entry.sources[i]);
  });
  useEffect(() => {
    for (const id of submissions.current.keys()) {
      if (id !== completed?.id && !unconfirmed.includes(id) && !activeTasks.some(task => task.id === id)) submissions.current.delete(id);
    }
  }, [activeTasks, unconfirmed, completed]);
  async function submitGeneration(event?: FormEvent, repeat = false) {
    event?.preventDefault();
    if (duplicate && !repeat) return;
    if (!canSubmit || !selectedModel || sending.current || (!repeat && overLimit)) return;
    sending.current = true;
    const requestId = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `vid-${Date.now()}`;

    setSubmitting(true);
    if (needsBoundaryCheck) setBoundaryConfirmed(false);
    setNotice("");
    try {
      const media = omni ? await Promise.all(omniFiles.map(readReferenceFile)) : undefined;
      // 两版共享提交时的草稿快照，每次调用使用独立请求标识。
      const ids = !repeat && count === 2 ? [requestId, `${requestId}-1`] : [requestId];
      writeStorageItem(receiptKey, ids.join(","), "sessionStorage");
      const results = await Promise.allSettled(ids.map(id => api.generate({
        request_id: id,
        mode,
        prompt: description,
        profile_id: selectedModel.id,
        aspect_ratio: aspectRatio,
        duration_sec: durationSec,
        resolution,
        with_audio: selectedModel.supportsAudio && withAudio,
        confirm_data_boundary: sendsMedia && needsBoundaryCheck ? boundaryConfirmed : undefined,
        confirm_fastaitoken_gateway: selectedModel.requiresFastAITokenGateway ? gatewayApproved || boundaryConfirmed : undefined,
        ...(videoEditing ? { reference_video: referenceVideo?.url } : {
          negative_prompt: negativePrompt.trim() || undefined,
          motion_level: selectedModel.supportsMotionLevel ? motionLevel : undefined,
          seed: selectedModel.publicMediaUpload ? undefined : seed.trim() || undefined,
          omni_media: media,
          parent_task_id: usesFrames ? parentTaskId : undefined,
          first_frame: usesFrames && firstFrame
            ? { label: firstFrame.label, data_url: firstFrame.url, width: firstFrame.width, height: firstFrame.height }
            : undefined,
          last_frame: usesFrames && selectedModel.supportsEndFrame && lastFrame
            ? { label: lastFrame.label, data_url: lastFrame.url, width: lastFrame.width, height: lastFrame.height }
            : undefined,
        }),
      })));
      const accepted = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
      const unknownIds: string[] = [];
      results.forEach((result, index) => {
        if (result.status === "fulfilled") return;
        const error: unknown = result.reason;
        if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
          setNotice(`${accepted.length ? "已提交一版，另一版" : ""}提交失败：${videoFailureMessage(error)}`);
          return;
        }
        unknownIds.push(ids[index]);
      });
      // 双版只对本次提交生效，避免下一稿沿用两次计费。
      if (ids.length === 2 && (accepted.length || unknownIds.length)) setCount(1);
      setUnconfirmed(unknownIds);
      for (const id of unknownIds) {
        submissions.current.set(id, { signature, sources });
        void recoverReceipt(id);
      }
      for (const task of accepted) submissions.current.set(task.id, { signature, sources });
      if (!accepted.length) return;
      if (gatewayKey && needsGatewayApproval && boundaryConfirmed) writeStorageItem(gatewayKey, "1");
      setTasks(prev => [...accepted, ...prev.filter(task => !accepted.some(item => item.id === task.id))]);
      const acceptedIds = accepted.map(task => task.id);
      setVersions(prev => [...prev, ...acceptedIds]);
      setComparison(acceptedIds.length === 2 ? acceptedIds : undefined);
    } catch (error) {
      setNotice(`提交失败：${videoFailureMessage(error)}`);
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  }

  const hasFilter = Boolean(query.trim() || modeFilter || statusFilter);
  const activeFilterCount = Number(Boolean(modeFilter)) + Number(Boolean(statusFilter));
  const focusedTask = useMemo(
    () => (focusedTaskId ? trackedTasks.find(item => item.id === focusedTaskId) ?? null : null),
    [focusedTaskId, trackedTasks],
  );
  const suggestedAspect = usesFrames && !followsFirstFrame && firstFrame && availableRatios.length
    ? aspectRatioFromDimensions(firstFrame.width, firstFrame.height, availableRatios)
    : null;
  const modelUnverified = Boolean(selectedModel)
    && !videoEditing
    && (selectedModel?.source === "default" || selectedModel?.source === "inferred" || selectedModel?.sizeFormat === "auto");
  const focusedIndex = focusedTask ? tasks.findIndex(item => item.id === focusedTask.id) : -1;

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

  const serviceStatusMessage = selectedModel?.unavailableReason ?? (!serviceReady
    ? "视频生成后端接口暂未接入，可先在此整理描述、风格与参考帧草稿。"
    : preview && !preview.eligible
      ? preview.error || preview.reason
      : "");

  const shot = tasks.find(item => item.id === shotId) ?? tasks.find(item => item.status === "done") ?? tasks[0];
  const gallery = library || batchMode || !shot || !hasConfiguredModels || Boolean(historyError);
  const workspace = useRef<HTMLElement>(null);
  const positions = useRef({ create: 0, review: 0, gallery: 0, cinema: 0 });
  const view = creating ? "create" : gallery ? "gallery" : cinema ? "cinema" : "review";
  // 切换视图时在绘制前恢复各自的位置，避免新内容继承上一页的滚动偏移。
  useLayoutEffect(() => {
    workspace.current!.scrollTop = positions.current[view];
  }, [view]);
  const showCanvas = enabled && shot && hasConfiguredModels;
  const editFrame = (frame: VideoFrameRef, last: boolean) => {
    const target = [selectedModel, ...models].find(item => item && !item.unavailableReason && !item.supportsReferenceVideo
      && item.modes.includes("image_to_video") && (!last || item.supportsEndFrame));
    if (!target) {
      setNotice("请先配置支持该参考帧的图生视频模型。");
      return;
    }
    setModelId(target.id);
    setMixedReference(false);
    setMode("image_to_video");
    setParentTaskId(undefined);
    setBoundaryConfirmed(false);
    if (last) setLastFrame(frame);
    if (!last) setFirstFrame(frame);
    setNotice(last ? "已设为尾帧" : "已设为首帧");
    if (!creating) openCreate();
  };
  function chooseModel(id: string) {
    if (selectedModel?.id === id) return;
    const model = models.find(item => item.id === id);
    const apply = () => {
      if (model?.supportsOmni) setResolution(defaultVideoResolution(model));
      setModelId(id);
      setBoundaryConfirmed(false);
    };
    const excluded = omni && omniFiles.length && !model?.supportsOmni ? "混合参考素材"
      : usesFrames && lastFrame && !model?.supportsEndFrame ? "尾帧" : "";
    if (!excluded) return apply();
    setConfirmAction({ title: `切换后将不提交${excluded}，素材仍保留在本页。继续切换？`, confirm: "切换模型", apply });
  }

  function changeDraft(patch: Partial<VideoDraft15>) {
    if (patch.mode) {
      const targetMode = patch.mode === "video_edit" ? "image_to_video" : patch.mode;
      const target = [selectedModel, ...models].find(item => item && !item.unavailableReason
        && item.modes.includes(targetMode) && Boolean(item.supportsReferenceVideo) === (patch.mode === "video_edit"));
      if (!target) return setNotice("暂无支持该模式的模型，请在设置中配置。");
      setMode(targetMode);
      setModelId(target.id);
      setParentTaskId(undefined);
      setBoundaryConfirmed(false);
    }
    if (patch.modelId) chooseModel(patch.modelId);
    if (patch.prompt !== undefined) setPrompt(patch.prompt);
    if (patch.durationSec) setDurationSec(patch.durationSec);
    if (patch.aspectRatio) setAspectRatio(patch.aspectRatio);
    if (patch.resolution) setResolution(patch.resolution);
    if (patch.withAudio !== undefined) setWithAudio(patch.withAudio);
    if (patch.motionLevel) setMotionLevel(patch.motionLevel);
    if (patch.negativePrompt !== undefined) setNegativePrompt(patch.negativePrompt);
    if (patch.seed !== undefined) setSeed(patch.seed);
    if (patch.count) {
      setCount(patch.count);
      setBoundaryConfirmed(false);
    }
    if (patch.camera !== undefined) setCamera(patch.camera);
    if (patch.style) setStylePreset(patch.style);
  }

  function focusDraft() {
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".video15 #prompt")?.focus());
  }

  function replaceDraft(title: string, apply: () => void) {
    if (prompt.trim() || firstFrame || lastFrame || referenceVideo || omniFiles.length) return setConfirmAction({ title, apply });
    apply();
  }

  function useExample(text: string) {
    if (prompt === text) return focusDraft();
    const fill = () => { setPrompt(text); focusDraft(); };
    if (!prompt.trim()) return fill();
    replaceDraft("用灵感示例替换当前描述？", fill);
  }

  function restoreTask(task: VideoTask, after?: () => void) {
    replaceDraft("用作品参数和描述替换当前草稿？", () => {
      reuseTask(task);
      after?.();
      setCamera("");
      setCount(1);
      setUndoFrames(undefined);
    });
  }

  // 续拍会替换整份草稿，审片页和创作页都先确认。
  function continueFromCard(task: VideoTask, after?: () => void) {
    replaceDraft("使用作品尾帧续拍并替换当前草稿？", () => {
      after?.();
      void extendFromCard(task);
    });
  }

  function continueFromFrame(task: VideoTask, frameUrl: string) {
    replaceDraft("使用作品尾帧续拍并替换当前草稿？", () => extendFromTail(task, frameUrl));
  }

  function openReview(task?: VideoTask) {
    if (task) {
      setTasks(prev => prev.some(item => item.id === task.id) ? prev : [task, ...prev]);
      setShotId(task.id);
    }
    setHistoryOpen(false);
    setCreating(false);
  }

  const networkWarning = activeTasks.filter(task => disconnected[task.id]).map(task => <div role="status" key={task.id}>
    暂时连不上「{task.prompt.slice(0, 22)}」，{disconnected[task.id] < 3 ? "正在重新查询进度" : "已暂停查询，联网后继续"}。
    <button type="button" onClick={() => retryPoll.current(task.id)}>查询任务状态</button>
  </div>);
  const receiptWarning = unconfirmed.map(id => <div key={id} role="alert">
    未收到提交回执，请先核对原任务 {id}，避免重复计费。
    <button type="button" onClick={() => void recoverReceipt(id)}>查询任务状态</button>
    <button type="button" onClick={() => setConfirmAction({ title: "已核对服务商记录？解除提示后再次生成可能重复计费。", apply: () => forgetReceipt(id) })}>已核对记录</button>
  </div>);
  const disabledReason = modelsError || serviceStatusMessage || endFrameWarning || (!enabled ? "请先登录"
    : modelsLoading ? "正在加载模型" : !selectedModel ? "请先配置视频模型"
    : unconfirmed.length ? "请先核对原任务" : !executionReady ? "正在核对模型资格" : (duplicate ? atConcurrencyLimit : overLimit) ? "同时最多生成 2 个视频，请减少数量或等待任务完成"
    : missingReference ? (omni ? "请添加图片或视频" : videoEditing ? "请添加参考视频" : "请添加首帧")
    : needsBoundaryCheck && !boundaryConfirmed ? confirmationHint : "");
  const newVideo = () => replaceDraft("新建视频并清空当前草稿？", () => {
    setSourceTask(undefined);
    setPrompt(""); setNegativePrompt(""); setSeed(""); setCamera(""); setStylePreset("none");
    setFirstFrame(undefined); setLastFrame(undefined); setUndoFrames(undefined); setOmniFiles([]); setMixedReference(false); setMissingMedia("");
    void selectReferenceVideo(); setParentTaskId(undefined); setVersions([]); setComparison(undefined);
    if (selectedModel?.supportsOmni) setResolution(defaultVideoResolution(selectedModel));
    setCount(1); focusDraft();
  });
  const createView = creating && (
    <VideoCreate onPaste={handlePaste} onDrop={handleDrop} onExample={useExample}>
      <VideoResults15 accountKey={String(accountKey ?? "default")} api={api} tasks={tasks}
        versionIds={versionIds} comparisonIds={comparisonIds} historyOpen={historyOpen}
        onCloseHistory={() => setHistoryOpen(false)} onOpenStudio={() => openReview()}
        draft={prompt.trim() ? { title: prompt, summary: `${selectedModel?.name ?? ""} · ${followsFirstFrame ? "跟随首帧" : aspectRatio} · ${durationSec}s` } : null}
        onEditDraft={focusDraft} onReuse={restoreTask} onProfessional={openReview}
        onOpenWorks={onOpenWorks} onArchive={id => setTasks(prev => prev.map(task => task.id === id ? { ...task, archived: true } : task))}
        onContinue={continueFromCard}
        onCancel={task => void cancelTask(task.id)}
        onRetry={task => checkTaskStatus(task.id)} onTaskChange={replaceTask} />
      <VideoComposer15 models={models} draft={{ omni, mode: videoEditing ? "video_edit" : mode, prompt,
        modelId: selectedModel?.id ?? modelId, durationSec, aspectRatio, resolution, withAudio, motionLevel,
        negativePrompt, seed, camera, count, style: stylePreset }} onChange={changeDraft}
        submittedPrompt={description} duplicate={duplicate ? {
          done: duplicate.status === "done",
          show: () => {
            setVersions(prev => prev.includes(duplicate.id) ? prev : [...prev, duplicate.id]);
            requestAnimationFrame(() => document.getElementById(`video-task-${duplicate.id}`)?.focus());
          },
          repeat: () => void submitGeneration(undefined, true),
        } : undefined}
        onGenerate={() => void submitGeneration()} busy={submitting} disabledReason={disabledReason}
        reasonTone={modelsError || serviceStatusMessage ? "error" : endFrameWarning ? "warning" : "hint"}
        onSettings={onOpenSettings} onExample={() => useExample(inspirations[(inspirations.findIndex(item => item.prompt === prompt) + 1) % inspirations.length].prompt)}
        saveStatus={!saved ? "草稿保存失败" : prompt || temporaryMedia ? "当前标签页已保存描述和参数" : ""}
        hasOutput={Boolean(latest)}>
        {networkWarning}{modelNotice}{receiptWarning}
        {referenceControls}
        {mode === "image_to_video" && !omni && (videoEditing ? (
          <div className="ref">
            <input ref={videoInputRef} hidden type="file" accept="video/mp4" aria-label="上传参考视频" onChange={event => {
              void selectReferenceVideo(event.target.files?.[0]); event.target.value = "";
            }} />
            <div className="slot">
              <button className={referenceVideo ? "filled" : ""} onClick={() => videoInputRef.current?.click()}>
                {referenceVideo ? <video muted preload="metadata" src={referenceVideo.url} /> : <Upload />}
                <span>{referenceVideo ? "更换参考视频" : "上传参考视频"}</span>
              </button>
            </div>
            {referenceVideo && <button aria-label="移除参考视频" onClick={() => void selectReferenceVideo()}><X /></button>}
            <small>MP4 · 最长 10 秒 · ≤ 32 MiB</small>
          </div>
        ) : (
          <div className="ref">
            <div className="slot">
              <FrameSlotPopover api={api} enabled={enabled} slotLabel="首帧" frame={firstFrame} disabled={!enabled}
                onSelect={frame => { setUndoFrames(undefined); editFrame(frame, false); }}
                onCrop={() => setCroppingFirstFrame(true)} onClear={() => {
                  setUndoFrames({ message: "已移除首帧", first: firstFrame, last: lastFrame }); setFirstFrame(undefined);
                  setBoundaryConfirmed(false); setParentTaskId(undefined);
                }} />
            </div>
            {selectedModel?.supportsEndFrame && <>
              <button data-a="swap" aria-label="交换首尾帧" disabled={!firstFrame && !lastFrame} onClick={() => {
                setUndoFrames({ message: "已交换首尾帧", first: firstFrame, last: lastFrame }); setFirstFrame(lastFrame); setLastFrame(firstFrame);
                setBoundaryConfirmed(false); setParentTaskId(undefined);
              }} title="交换首尾帧">⇄</button>
              <div className="slot">
                <FrameSlotPopover api={api} enabled={enabled} slotLabel="尾帧" frame={lastFrame} disabled={!enabled}
                  onSelect={frame => { setUndoFrames(undefined); editFrame(frame, true); }}
                  onClear={() => {
                    setUndoFrames({ message: "已移除尾帧", first: firstFrame, last: lastFrame }); setLastFrame(undefined); setBoundaryConfirmed(false);
                  }} />
              </div>
            </>}
            {undoFrames && <span className="frameUndo15" role="status">{undoFrames.message}<button onClick={() => {
              setFirstFrame(undoFrames.first); setLastFrame(undoFrames.last); setUndoFrames(undefined); setBoundaryConfirmed(false);
            }}>撤销</button></span>}
          </div>
        ))}
        {usesFrames && parentTaskId && <p className="hint15" role="status">
          <Link2 aria-hidden="true" />续拍衔接上一镜头
          <button type="button" className="bare" aria-label="取消续拍关联" onClick={() => setParentTaskId(undefined)}><X /></button>
        </p>}
        {suggestedAspect && suggestedAspect !== aspectRatio && <p className="hint15" role="status">
          首帧比例更接近 {suggestedAspect}
          <button type="button" className="bare" onClick={() => setAspectRatio(suggestedAspect)}>切换为 {suggestedAspect}</button>
          <button type="button" className="bare" onClick={() => setCroppingFirstFrame(true)}><Crop aria-hidden="true" />裁剪构图</button>
        </p>}
        {modelUnverified && <p className="hint15" role="status">
          {selectedModel?.name} 的参数由系统推断，可能与服务商实际支持不一致，请核对模型配置。
        </p>}
        {temporaryMedia && <small>刷新后需重选{temporaryMedia}</small>}
        {missingMedia && !temporaryMedia && <small>上次草稿需重选{missingMedia}</small>}
        {boundaryCheck}
      </VideoComposer15>
      {enabled && !modelsLoading && !selectedModel && <div className="row setup15">
        <h2>{modelsError || "尚未配置视频模型"}</h2>
        <button onClick={onOpenSettings}>配置模型</button>
        {onOpenWorks && <button onClick={onOpenWorks}>我的作品</button>}
      </div>}
      {notice && <p role="status">{notice}</p>}
      {historyError && <p role="alert">{historyError}<button onClick={() => setRefreshTick(n => n + 1)}>重新加载</button></p>}
    </VideoCreate>
  );

  return (
    <>
      <Dialog open={!!confirmAction} onOpenChange={open => { if (!open) setConfirmAction(undefined); }}>
        <DialogContent className="action-dialog is-delete video-confirm" backdropClassName="action-dialog-backdrop">
          <DialogTitle>{confirmAction?.title}</DialogTitle>
          <div className="action-dialog-actions">
            <ActionButton variant="ghost" onClick={() => setConfirmAction(undefined)}>取消</ActionButton>
            <ActionButton variant={confirmAction?.danger ? "danger" : "primary"} icon={confirmAction?.danger ? <Trash2 size={15} /> : undefined}
              onClick={() => { confirmAction?.apply(); setConfirmAction(undefined); }}>{confirmAction?.confirm ?? "确认"}</ActionButton>
          </div>
        </DialogContent>
      </Dialog>
    <section ref={workspace} onScroll={event => { positions.current[view] = event.currentTarget.scrollTop; }}
      className={creating ? "video15" : `studio video-studio vu-workspace${cinema ? " vu-cinema" : ""}${gallery ? " vu-gallery" : ""}`}
      data-look={creating ? "1" : undefined} data-layout={creating ? "2" : undefined} aria-label="视频创作工作台">
      <header id="head" className="videoHeader">
        <strong className="video-title">视频创作</strong>
        <div className="videoSwitch" role="group" aria-label="视频工作区">
          <button type="button" aria-pressed={creating} onClick={() => { if (!creating) openCreate(false); }}>创作</button>
          <button type="button" aria-pressed={!creating} onClick={() => { if (creating) openReview(); }}>审片</button>
        </div>
        {creating ? <div className="row">
          <button className="bare" onClick={() => setHistoryOpen(true)}><History />生成记录</button>
          <button onClick={newVideo}><Plus />新建视频</button>
        </div> : <>
        <div className="studio-actions">
        <button type="button" aria-pressed={cinema} onClick={() => { setCinema(!cinema); setLibrary(false); }}>
          <Clapperboard size={16} aria-hidden="true" />影院模式
        </button>
        <Popover.Root open={trayOpen} onOpenChange={setTrayOpen}>
          <Popover.Trigger
            render={<button type="button" className={activeTasks.length > 0 ? "video-tray-trigger is-busy" : "video-tray-trigger"} aria-label={`进行中的任务 ${activeTasks.length}/${MAX_ACTIVE_TASKS}`} />}
          >
            <Activity size={15} aria-hidden="true" />任务 {activeTasks.length}/{MAX_ACTIVE_TASKS}
          </Popover.Trigger>
          <PopoverContent className="video-popover video-tray-popover" side="bottom" align="end" sideOffset={8}>
            <strong>进行中的任务 · 最多同时 {MAX_ACTIVE_TASKS} 个</strong>
            {activeTasks.length === 0 ? (
              <p className="studio-muted">当前没有进行中的视频任务。</p>
            ) : activeTasks.map(task => (
              <div className="video-tray-row" key={task.id}>
                <div className="video-tray-info">
                  <p title={task.prompt}>{task.prompt}</p>
                  <small>{taskModelLabel(task)} · {videoTaskStatus(task)} {task.progress ? `${task.progress}%` : ""} · 已耗时 {formatTimecode(task.elapsedSec)}</small>
                  <div className="video-progress-track" aria-hidden="true">
                    <span style={{ width: `${task.progress}%` }} />
                  </div>
                </div>
                <div className="video-tray-actions">
                  <button type="button" onClick={() => { setTrayOpen(false); setFocusedTaskId(task.id); }}>查看</button>
                  <button type="button" onClick={() => void cancelTask(task.id)}>停止跟踪</button>
                </div>
              </div>
            ))}
            {typeof Notification !== "undefined" && (
              <label className="video-notify-toggle">
                <span>完成时通知我</span>
                <Switch.Root
                  className="video-switch"
                  aria-label="完成时通知我"
                  checked={notifyOnDone}
                  onCheckedChange={checked => void toggleNotify(checked)}
                >
                  <Switch.Thumb className="video-switch-thumb" />
                </Switch.Root>
              </label>
            )}
          </PopoverContent>
        </Popover.Root>
          {onOpenWorks && (
            <button type="button" onClick={onOpenWorks}>
              <GalleryHorizontalEnd size={16} aria-hidden="true" />我的作品
            </button>
          )}
          <button type="button" onClick={onOpenSettings}>
            <Settings2 size={16} aria-hidden="true" />配置模型
          </button>
        </div>
        {/* 有全局提示时通知走 Toast，只在缺少提示区时把通知留在页头。 */}
        {(networkWarning.length > 0 || receiptWarning.length > 0 || (!feedback && notice)) && <div className="studio-feedback" aria-live="polite">
          {networkWarning}{receiptWarning}
          {!feedback && notice && <span>{notice}</span>}
        </div>}
        </>}
      </header>
      {creating ? createView : <>
      {showCanvas && <VideoScreen api={api} tasks={tasks} selected={shot} cinema={cinema}
        suspended={!enabled || gallery || Boolean(focusedTask)}
        canEnd={models.some(item => !item.unavailableReason && item.supportsEndFrame)}
        onSelect={setShotId} onHistory={() => setLibrary(true)} onStar={task => void toggleStar(task)}
        onDetail={task => setFocusedTaskId(task.id)} onReuse={task => restoreTask(task)}
        onFrame={editFrame} onExtend={continueFromFrame} />}
      <div className="vu-library">
      <div className="studio-tools video-tools">
        {shot && hasConfiguredModels && <button onClick={() => {
          setLibrary(false);
          setBatchMode(false);
          setSelectedIds(new Set());
          setHistoryError("");
        }}>返回画布</button>}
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

        <Popover.Root>
          <Popover.Trigger
            render={
              <button
                type="button"
                className={activeFilterCount > 0 ? "video-tool-btn has-custom" : "video-tool-btn"}
                aria-label={activeFilterCount > 0 ? `筛选，已启用 ${activeFilterCount} 项` : "筛选"}
              />
            }
          >
            <ListFilter size={15} aria-hidden="true" />筛选
            {activeFilterCount > 0 && <span className="video-tool-badge" aria-hidden="true">{activeFilterCount}</span>}
          </Popover.Trigger>
          <PopoverContent className="video-popover video-filter-popover" side="bottom" align="start" sideOffset={8}>
            <div className="video-popover-section">
              <span className="video-popover-label">创作模式</span>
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
            </div>
            <label className="video-popover-section">
              <span className="video-popover-label">任务状态</span>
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
            </label>
            {activeFilterCount > 0 && (
              <button
                type="button"
                className="video-inline-btn"
                onClick={() => {
                  setModeFilter("");
                  setStatusFilter("");
                }}
              >
                清除筛选
              </button>
            )}
          </PopoverContent>
        </Popover.Root>

        <div className="video-filter-pills video-view-toggle" role="group" aria-label="画廊视图">
          <button
            type="button"
            title="整齐网格（竖屏/方图防裁切）"
            aria-label="整齐"
            aria-pressed={galleryLayout === "grid"}
            onClick={() => setGalleryLayout("grid")}
          >
            <LayoutGrid size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            title="按视频真实画幅比例展示"
            aria-label="原比例"
            aria-pressed={galleryLayout === "natural"}
            onClick={() => setGalleryLayout("natural")}
          >
            <Proportions size={14} aria-hidden="true" />
          </button>
        </div>



        <span className="video-result-count">共 {tasks.length} 条</span>

        <Popover.Root open={moreOpen} onOpenChange={setMoreOpen}>
          <Popover.Trigger
            render={
              <button
                type="button"
                className={batchMode ? "video-tool-btn has-custom" : "video-tool-btn"}
                aria-label="更多操作"
              />
            }
          >
            <Ellipsis size={16} aria-hidden="true" />
          </Popover.Trigger>
          <PopoverContent className="video-popover video-more-popover" side="bottom" align="end" sideOffset={8}>
            <button
              type="button"
              aria-pressed={batchMode}
              disabled={tasks.length === 0}
              onClick={() => {
                setBatchMode(prev => !prev);
                setSelectedIds(new Set());
                setMoreOpen(false);
              }}
            >
              <CheckSquare size={15} aria-hidden="true" />批量管理
            </button>
            <button
              type="button"
              onClick={() => {
                setRefreshTick(tick => tick + 1);
                setMoreOpen(false);
              }}
            >
              <RefreshCw size={15} aria-hidden="true" />刷新视频列表
            </button>
          </PopoverContent>
        </Popover.Root>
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
              <button type="button" className="video-batch-danger" disabled={selectedIds.size === 0} onClick={() => setConfirmAction({
                title: `删除选中的 ${selectedIds.size} 条视频记录？视频文件会一并删除，无法恢复。`,
                apply: () => void batchDeleteSelected(),
                confirm: "删除",
                danger: true,
              })}>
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

        {gallery && hasConfiguredModels && serviceStatusMessage && (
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
            <p>{hasFilter ? "换个关键词，或调整模式与任务状态筛选。" : "在创作页写下画面描述，生成的视频会出现在这里。"}</p>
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
              ) : <button type="button" onClick={() => openCreate()}>去创作</button>}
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
                  <div className="video-card-media">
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
                            <span className="video-progress-ring" aria-hidden="true">
                              <svg viewBox="0 0 44 44">
                                <circle className="video-progress-ring-track" cx="22" cy="22" r="19" />
                                <circle
                                  className="video-progress-ring-value"
                                  cx="22"
                                  cy="22"
                                  r="19"
                                  strokeDasharray={`${(task.progress / 100) * PROGRESS_RING_LENGTH} ${PROGRESS_RING_LENGTH}`}
                                />
                              </svg>
                              <strong>{task.status === "queued" ? "排队" : task.progress ? `${task.progress}%` : "生成中"}</strong>
                            </span>
                            {/* 只显示服务商返回的进度和实际耗时，不估算剩余时间。 */}
                            <span>{task.status === "queued" ? "等待空闲通道" : `已耗时 ${formatTimecode(task.elapsedSec)}`}</span>
                          </div>
                        </div>
                      ) : task.status === "done" ? (
                        <VideoCardPreview
                          task={task}
                          loadThumbnail={api.thumbnail}
                          videoStream={api.videoStream}
                          galleryLayout={galleryLayout}
                        />
                      ) : (
                        <span
                          className={`studio-placeholder video-card-placeholder${task.firstFrame ? " has-frame" : ""}`}
                          style={task.firstFrame ? { backgroundImage: `url(${JSON.stringify(task.firstFrame.url)})` } : undefined}
                        >
                          <Film aria-hidden="true" />
                          {task.error && <small className="video-card-error-brief">{task.error}</small>}
                          {task.status === "failed" && failureHint(task.error) && <small className="video-card-hint">{failureHint(task.error)}</small>}
                        </span>
                      )}

                      <span className="video-card-corner-top">
                        {task.status !== "done" ? (
                          <span className={`studio-state ${task.status}`}>{videoTaskStatus(task)}</span>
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
                            {formatTimecode(task.durationSec)}
                          </span>
                        </span>
                      )}
                    </button>

                    {!batchMode && (
                      <div className={`video-card-actions${inProgress ? " is-compact" : ""}`} data-persist={task.status === "done" ? undefined : ""}>
                        {inProgress && (
                          <>
                            <button type="button" aria-label="关注进度" title="关注进度，完成时提醒" onClick={() => watchTaskProgress(task)}>
                              <BellRing size={14} aria-hidden="true" />
                            </button>
                            <button type="button" aria-label="停止跟踪" title="停止跟踪" onClick={() => void cancelTask(task.id)}>
                              <XCircle size={14} aria-hidden="true" />
                            </button>
                          </>
                        )}
                        {task.status === "uncertain" && task.canQuery !== false && (
                          <button type="button" onClick={() => checkTaskStatus(task.id)}>
                            <RefreshCw size={12} aria-hidden="true" />查询任务状态
                          </button>
                        )}
                        {isFailedLike && (
                          <button type="button" onClick={() => restoreTask(task)}>
                            <RotateCcw size={12} aria-hidden="true" />复用参数
                          </button>
                        )}
                        {task.status === "done" && (
                          <>
                            <button type="button" onClick={() => restoreTask(task)}>
                              复用参数
                            </button>
                            <button type="button" onClick={() => continueFromCard(task)}>
                              续拍
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="studio-card-body video-card-body">
                    <strong title={task.prompt}>{task.prompt}</strong>
                    <div className="video-card-meta">
                      <span>{taskModelLabel(task)} · {task.aspectRatio} · {VIDEO_MODE_TEXT[task.mode]}</span>
                      <time dateTime={task.createdAt}>{formatCreatedAt(task.createdAt)}</time>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      </div>
      </>}
    </section>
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
          key={focusedTask.id}
          api={api}
          task={focusedTask}
          hasParentTask={Boolean(focusedTask.parentTaskId && tasks.some(item => item.id === focusedTask.parentTaskId))}
          navigation={focusedIndex >= 0 && tasks.length > 1 ? { index: focusedIndex, total: tasks.length, onStep: step => setFocusedTaskId(tasks[(focusedIndex + step + tasks.length) % tasks.length].id) } : undefined}
          onSelectTask={id => setFocusedTaskId(id)}
          onClose={() => setFocusedTaskId(null)}
          onReuse={task => restoreTask(task)}
          onExtendFromTail={continueFromFrame}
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
    </>
  );
}
