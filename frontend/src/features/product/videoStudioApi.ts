import { ApiError, createApiClient, fetchWithTimeout } from "../../api/client";
import { sessionHeaders } from "../../api/sessionHeaders";
import type { LibrarySource, ModelCatalog, ModelConnection, ModelProfile, VideoOptions } from "../../types";
import { modelCategories } from "../chat/model-categories";
import { createImageStudioApi } from "./imageStudioApi";

export type VideoMode = "text_to_video" | "image_to_video";
export type VideoStatus = "queued" | "running" | "done" | "failed" | "uncertain" | "cancelled";
export type VideoAspectRatio = VideoOptions["aspectRatios"][number];
export type VideoResolution = VideoOptions["resolutions"][number];
export type VideoMotionLevel = "gentle" | "normal" | "dynamic";
export type VideoStylePreset = "none" | "product_ad" | "cinema" | "anime" | "aerial_timelapse" | "documentary";
export type VideoEnhanceMode = "balanced" | "realistic_camera" | "mood_atmosphere" | "ambient_audio";

export type VideoFrameRef = {
  id: string;
  label: string;
  url: string;
  width: number;
  height: number;
  source: "upload" | "works" | "library" | "captured";
};

export type VideoReferenceCandidate = {
  id: string;
  label: string;
  width: number;
  height: number;
  source: "works" | "library";
  loadThumb: (signal?: AbortSignal) => Promise<Blob>;
  loadOriginal: (signal?: AbortSignal) => Promise<Blob>;
};

/** 可供视频工作区选择的模型参数、来源与计费信息。 */
export type VideoModelOption = VideoOptions & {
  id: string;
  name: string;
  serviceName: string;
  summary: string;
  requiresBoundaryConfirmation: boolean;
  gatewayConnection?: string;
  usdPerSec720p: number | null;
  usdPerSec1080p: number | null;
  audioMultiplier: number;
  isLocalFree?: boolean;
};

export type VideoModelPreview = {
  purpose: "video";
  eligible: boolean;
  profile_id: string | null;
  connection_id: string | null;
  model_name: string | null;
  reason: string;
  error?: string;
};

/** 视频历史任务。混合参考仅返回各类素材的数量。 */
export type VideoTask = {
  omniMedia?: { images: number; videos: number; audio: number };
  id: string;
  mode: VideoMode;
  prompt: string;
  negativePrompt?: string;
  status: VideoStatus;
  canQuery?: boolean;
  providerCancelled?: boolean;
  progress: number;
  elapsedSec: number;
  createdAt: string;
  durationSec: number;
  aspectRatio: VideoAspectRatio;
  resolution: VideoResolution;
  withAudio: boolean;
  motionLevel?: VideoMotionLevel;
  seed?: string;
  modelId: string;
  modelName: string;
  serviceName: string;
  firstFrame?: VideoFrameRef;
  lastFrame?: VideoFrameRef;
  parentTaskId?: string;
  error?: string;
  archived?: boolean;
};

/** 按服务商回执显示任务状态，缺少取消回执时仅说明已停止跟踪。 */
export function videoTaskStatus(task: VideoTask) {
  return task.providerCancelled ? "已取消生成" : VIDEO_STATUS_TEXT[task.status];
}

/** 用于历史和版本比较的混合参考摘要，不包含原始素材。 */
export function omniSummary(media: NonNullable<VideoTask["omniMedia"]>) {
  return `混合参考 · ${media.images} 张图片、${media.videos} 段视频、${media.audio} 段音频`;
}

/** 视频生成请求，混合参考使用本地文件的 data URL，与首尾帧和参考视频互斥。 */
export type VideoGenerateRequest = {
  omni_media?: string[];
  request_id: string;
  mode: VideoMode;
  prompt: string;
  negative_prompt?: string;
  profile_id: string;
  aspect_ratio: VideoAspectRatio;
  duration_sec: number;
  resolution: VideoResolution;
  with_audio: boolean;
  motion_level?: VideoMotionLevel;
  seed?: string;
  parent_task_id?: string;
  confirm_data_boundary?: boolean;
  confirm_fastaitoken_gateway?: boolean;
  reference_video?: string;
  first_frame?: { label: string; data_url: string; width: number; height: number };
  last_frame?: { label: string; data_url: string; width: number; height: number };
};

export type VideoHistoryQuery = {
  offset?: number;
  limit?: number;
  q?: string;
  mode?: VideoMode;
  status?: VideoStatus;
  signal?: AbortSignal;
};

export type VideoHistoryResult = {
  items: VideoTask[];
  has_more: boolean;
  serviceReady: boolean;
};

export const VIDEO_STATUS_TEXT: Record<VideoStatus, string> = {
  queued: "排队中",
  running: "生成中",
  done: "已完成",
  failed: "生成失败",
  uncertain: "结果待确认",
  cancelled: "已停止跟踪",
};

export const VIDEO_MODE_TEXT: Record<VideoMode, string> = {
  text_to_video: "文生视频",
  image_to_video: "图生视频",
};

export const VIDEO_MOTION_TEXT: Record<VideoMotionLevel, string> = {
  gentle: "柔和微动",
  normal: "自然运镜",
  dynamic: "高动态",
};

/** 镜头运动库：label 会拼进提示词，motion 对应预览动画的 data-motion。 */
export const CAMERA_MOTIONS = [
  { label: "缓慢推镜", motion: "push" },
  { label: "缓慢拉远", motion: "pull" },
  { label: "向左横摇", motion: "pan-left" },
  { label: "向右横摇", motion: "pan-right" },
  { label: "环绕拍摄", motion: "orbit" },
  { label: "手持跟拍", motion: "handheld" },
  { label: "升降镜头", motion: "crane" },
  { label: "固定机位", motion: "static" },
] as const;

/** 描述词库：点选后拼进提示词，景别词与运镜库互补。 */
export const PROMPT_TERM_GROUPS = [
  { label: "主体", terms: ["年轻女子", "老人", "小猫", "机器人", "跑车", "花朵"] },
  { label: "动作", terms: ["奔跑", "转身", "微笑", "挥手", "漫步", "随风飘动", "缓缓盛开", "起飞"] },
  { label: "景别", terms: ["特写", "近景", "中景", "全景", "远景", "俯拍", "仰拍", "微距"] },
  { label: "光线", terms: ["黄金时刻", "逆光", "柔和漫射光", "霓虹灯光", "月光", "晨雾光线"] },
] as const;

/** 按服务商错误文本给出下一步建议，无法归类时返回 null。 */
export function failureHint(error: string | undefined): string | null {
  if (!error) return null;
  if (/审核|违规|敏感|safety|policy|moderation/i.test(error)) return "调整描述后重试";
  if (/额度|余额|quota|insufficient|billing/i.test(error)) return "检查服务商额度后重试";
  if (/超时|timeout|timed out/i.test(error)) return "服务繁忙，稍后用原参数重试";
  return null;
}

/** 卡片创建时间：当天显示时分，昨天加前缀，更早显示月日。 */
export function formatCreatedAt(iso: string, now = new Date()): string {
  const created = new Date(iso);
  const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const daysAgo = Math.round((dayStart(now) - dayStart(created)) / 86_400_000);
  const clock = `${String(created.getHours()).padStart(2, "0")}:${String(created.getMinutes()).padStart(2, "0")}`;
  if (daysAgo === 0) return clock;
  return daysAgo === 1 ? `昨天 ${clock}` : `${created.getMonth() + 1}月${created.getDate()}日`;
}

export const VIDEO_STYLE_PRESETS: {
  id: VideoStylePreset;
  label: string;
  promptTag: string;
  description: string;
}[] = [
  { id: "none", label: "无预设", promptTag: "", description: "自由描述，不附带固定风格词" },
  { id: "product_ad", label: "产品广告", promptTag: "商业棚拍质感，干净布光突出产品材质细节", description: "适合电商静物、饮料护肤品展示" },
  { id: "cinema", label: "电影叙事", promptTag: "35mm 电影胶片感，柔和景深与戏剧性光影", description: "适合人物故事、城市街景与氛围镜头" },
  { id: "anime", label: "动漫二次元", promptTag: "日系动画电影质感，通透赛璐璐色彩与细腻光斑", description: "适合插画角色与奇幻场景" },
  { id: "aerial_timelapse", label: "航拍延时", promptTag: "高空广角航拍，流畅延时推进与宏大空间纵深", description: "适合自然风光、城市天际线" },
  { id: "documentary", label: "纪录片手持", promptTag: "自然光写实纪录片质感，轻度手持呼吸感", description: "适合真实生活切片与街拍" },
];

export const VIDEO_ENHANCE_MODES: {
  id: VideoEnhanceMode;
  label: string;
  hint: string;
  audioRecommended?: boolean;
}[] = [
  { id: "balanced", label: "综合润色", hint: "补全镜头运动与光影细节" },
  { id: "realistic_camera", label: "偏写实运镜", hint: "强化机位、焦段与物理运动轨迹" },
  { id: "mood_atmosphere", label: "偏情绪氛围", hint: "强化色调、天气与环境层次" },
  { id: "ambient_audio", label: "补全环境音效", hint: "补充自然声场与环境音提示", audioRecommended: true },
];

export const VIDEO_PROMPT_EXAMPLES: { label: string; mode: VideoMode; prompt: string }[] = [
  {
    label: "雨夜街景",
    mode: "text_to_video",
    prompt: "雨夜霓虹街道慢推镜头，潮湿路面倒映青紫霓虹灯光，细雨轻轻飘落，电影质感。",
  },
  {
    label: "微观水滴",
    mode: "text_to_video",
    prompt: "微距镜头拍摄荷叶上的晶莹水滴缓缓凝聚并滑落，清晨柔和逆光，浅景深。",
  },
  {
    label: "咖啡升温",
    mode: "image_to_video",
    prompt: "固定机位，窗边晨光缓缓移动，陶瓷咖啡杯口升起细腻柔和的热气，氛围宁静温暖。",
  },
  {
    label: "森林漫步",
    mode: "image_to_video",
    prompt: "缓慢推镜，雨后森林里的小狐狸轻轻转动耳朵并向前迈步，露珠从叶片滴落。",
  },
];

function isLocalEndpoint(baseUrl: string): boolean {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl.trim());
}

// 旧版模型目录没有 video_options，仅在此时按名称推断。
function legacyVideoOptions(name: string): VideoOptions {
  const normalized = name.trim().toLowerCase();
  const isVeo = /veo/.test(normalized);
  const isSora = /sora/.test(normalized);
  const isKling = /kling/.test(normalized);
  const isWan = /(?:^|\/)wan[-_.]?\d/.test(normalized);

  const modes: VideoMode[] = isWan && !/i2v|flf2v/.test(normalized)
    ? ["text_to_video"]
    : ["text_to_video", "image_to_video"];
  const supportsEndFrame = isVeo || isKling || /flf2v|end[-_]?frame/.test(normalized);
  const supportsAudio = isVeo || isSora;
  const supportsMotionLevel = isKling;
  const durations = isSora || isKling ? [5, 10] : isVeo ? [4, 6, 8] : [4, 5];
  const resolutions: VideoResolution[] = isWan ? ["720p"] : ["720p", "1080p"];
  const aspectRatios: VideoAspectRatio[] = isWan ? ["16:9", "9:16"] : ["16:9", "9:16", "1:1"];

  return {
    source: "inferred",
    sizeFormat: "pixels",
    modes,
    aspectRatios,
    durations,
    resolutions,
    supportsEndFrame,
    supportsAudio,
    supportsMotionLevel,
  };
}

/** 根据模型档案与可选连接返回工作区选项，优先采用服务端解析的视频参数。 */
export function inferVideoModelOption(profile: ModelProfile, connection?: ModelConnection): VideoModelOption {
  const baseUrl = connection?.model_base_url ?? "";
  const local = isLocalEndpoint(baseUrl);
  const options = profile.video_options ?? legacyVideoOptions(profile.model_name);
  const tags = [
    options.modes.length > 1 ? "图生/文生" : `仅${VIDEO_MODE_TEXT[options.modes[0]]}`,
    options.supportsEndFrame && "首尾帧",
    options.supportsOmni && "混合参考",
    options.supportsAudio || options.nativeAudio ? "原生音频" : "无声",
    options.supportsMotionLevel && "运动强度",
  ];
  return {
    ...options,
    id: profile.id,
    name: profile.model_name,
    serviceName: connection?.name || "模型连接",
    gatewayConnection: `${profile.connection_id}:${connection?.revision ?? 0}`,
    summary: options.supportsReferenceVideo ? "视频编辑" : tags.filter(Boolean).join(" · "),
    requiresBoundaryConfirmation: Boolean(options.publicMediaUpload || (!local && baseUrl)),
    usdPerSec720p: local ? 0 : null,
    usdPerSec1080p: local ? 0 : null,
    audioMultiplier: 1.2,
    isLocalFree: local,
  };
}

/** 参考帧裁剪与续拍预览使用的各画幅像素尺寸。 */
export const VIDEO_FRAME_SIZES: Record<VideoAspectRatio, { width: number; height: number }> = {
  "16:9": { width: 1280, height: 720 },
  "9:16": { width: 720, height: 1280 },
  "1:1": { width: 960, height: 960 },
  "21:9": { width: 1584, height: 672 },
  "9:21": { width: 672, height: 1584 },
  "4:3": { width: 1104, height: 832 },
  "3:4": { width: 832, height: 1104 },
};

/** 根据参考帧宽高，在当前模型允许的画幅中选择最接近的一项。 */
export function aspectRatioFromDimensions(width: number, height: number, ratios: VideoAspectRatio[]): VideoAspectRatio {
  if (!width || !height) return "16:9";
  const distance = (key: VideoAspectRatio) =>
    Math.abs(Math.log((width / height) / (VIDEO_FRAME_SIZES[key].width / VIDEO_FRAME_SIZES[key].height)));
  return ratios.reduce((best, key) => distance(key) < distance(best) ? key : best);
}

/** 将秒数格式化为 00:00 时间码。 */
export function formatTimecode(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const min = Math.floor(safe / 60);
  const sec = safe % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

/** 根据模型、时长、分辨率与音频开关估算生成所需秒数。 */
export function estimateGenerationSeconds(
  model: VideoModelOption,
  durationSec: number,
  resolution: VideoResolution,
  withAudio: boolean,
): number {
  const base = model.isLocalFree ? 35 : 45;
  const durationFactor = durationSec * (resolution === "1080p" ? 6 : 4);
  const audioFactor = model.supportsAudio && withAudio ? 12 : 0;
  return base + durationFactor + audioFactor;
}

/** 根据模型单价元数据计算预估费用（无单价时返回 null，本地模型返回 0）。 */
export function estimateGenerationCostUsd(
  model: VideoModelOption,
  durationSec: number,
  resolution: VideoResolution,
  withAudio: boolean,
): number | null {
  if (model.isLocalFree) return 0;
  const perSec = resolution === "1080p" ? model.usdPerSec1080p : resolution === "720p" ? model.usdPerSec720p : null;
  if (perSec === null) return null;
  const multiplier = model.supportsAudio && withAudio ? model.audioMultiplier : 1;
  return Number((perSec * durationSec * multiplier).toFixed(2));
}

/** 格式化费用展示文案，并标记高规格消耗阈值。 */
export function formatEstimatedCost(usd: number | null): { text: string; isHighCost: boolean } {
  if (usd === null) return { text: "费用以服务商为准", isHighCost: false };
  if (usd === 0) return { text: "本地免费", isHighCost: false };
  return {
    text: `约 $${usd.toFixed(2)}`,
    isHighCost: usd >= 0.6,
  };
}

/** 对视频描述进行结构化润色，支持细分方向与风格预设。 */
export function enhanceVideoPrompt(
  rawPrompt: string,
  mode: VideoMode,
  options?: {
    frameLabel?: string;
    style?: VideoStylePreset;
    enhanceMode?: VideoEnhanceMode;
    withAudio?: boolean;
  },
): string {
  const trimmed = rawPrompt.trim().replace(/[。！!]+$/, "");
  const enhanceMode = options?.enhanceMode ?? "balanced";
  const stylePreset = VIDEO_STYLE_PRESETS.find(item => item.id === options?.style);

  const base = trimmed || (mode === "image_to_video"
    ? `围绕「${options?.frameLabel || "参考画面"}」呈现自然微动`
    : "电影级宽幅构图，主体动作流畅自然");

  const parts = [base];
  if (stylePreset?.promptTag && !base.includes(stylePreset.promptTag)) {
    parts.push(stylePreset.promptTag);
  }
  if (enhanceMode === "realistic_camera") {
    parts.push("50mm 标准焦段缓慢推进，机位稳定，物理光影与材质细节真实自然");
    return `${parts.join("，")}。`;
  }
  if (enhanceMode === "mood_atmosphere") {
    parts.push("空气感柔光与细腻丁达尔光影，环境氛围浓厚，浅景深层次分明");
    return `${parts.join("，")}。`;
  }
  if (enhanceMode === "ambient_audio") {
    parts.push(options?.withAudio === false
      ? "画面伴随微风拂过、环境轻响与空间氛围提示"
      : "伴随真实环境音效、细微空气声场与清晰空间混响");
    return `${parts.join("，")}。`;
  }
  if (!/推镜|拉镜|环绕|跟拍|固定机位|俯拍|航拍/.test(base)) {
    parts.push(mode === "image_to_video" ? "镜头平滑微推" : "电影级缓慢推镜");
  }
  if (!/光|影|逆光|柔光|霓虹|氛围|景深|质感/.test(base)) {
    parts.push("自然光影层次分明，浅景深质感");
  }
  return `${parts.join("，")}。`;
}

/** 按任务 ID 生成确定性的轻量音频波形柱高度数组（0.18–1.0）。 */
export function buildWaveformBars(seedId: string, count = 36): number[] {
  let hash = 2166136261;
  for (let i = 0; i < seedId.length; i += 1) {
    hash ^= seedId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const bars: number[] = [];
  for (let i = 0; i < count; i += 1) {
    hash = Math.imul(hash ^ (i + 1), 16777619);
    const norm = ((hash >>> 0) % 1000) / 1000;
    const envelope = Math.sin(((i + 0.5) / count) * Math.PI);
    bars.push(Number((0.18 + (0.35 + norm * 0.65) * (0.45 + envelope * 0.55) * 0.82).toFixed(2)));
  }
  return bars;
}

export function isVideoStudioBusy(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 409 && error.details?.code === "video_studio_busy";
}

export function videoFailureMessage(error: unknown): string {
  return error instanceof Error ? error.message : "操作未完成，请检查连接";
}

const GENERATION_TIMEOUT = 330_000;
const jsonPost = (body: unknown, signal?: AbortSignal): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
  signal,
});

/**
 * 创建视频工作台 API 客户端，接入真实模型列表、模型预览、我的作品/资料库素材与视频任务接口。
 */
export function createVideoStudioApi(
  apiBase: string,
  accessToken: string,
  fetchJson: ReturnType<typeof createApiClient>,
) {
  const imageApi = createImageStudioApi(apiBase, accessToken, fetchJson);

  async function fetchBlob(path: string, signal?: AbortSignal): Promise<Blob> {
    const response = await fetchWithTimeout(`${apiBase}${path}`, {
      signal,
      headers: sessionHeaders(apiBase, accessToken),
      cache: "no-store",
    });
    if (!response.ok) {
      throw new ApiError(response.status === 404 ? "找不到该媒体资源" : `无法读取资源（${response.status}）`, response.status);
    }
    return response.blob();
  }

  return {
    preview: (profileId?: string | null, signal?: AbortSignal) =>
      fetchJson<VideoModelPreview>(
        "/agent/model-selection/preview",
        jsonPost({ purpose: "video", ...(profileId ? { profile_id: profileId } : {}) }, signal),
      ),

    async listModels(signal?: AbortSignal): Promise<VideoModelOption[]> {
      const catalog = await fetchJson<ModelCatalog>("/agent/model-connections", { signal });
      const connections = new Map(catalog.connections.map(item => [item.id, item]));
      const options: VideoModelOption[] = [];
      for (const profile of catalog.profiles) {
        if (!profile.enabled) continue;
        const conn = connections.get(profile.connection_id);
        if (!conn || !conn.enabled) continue;
        const purposes = profile.supported_purposes ?? profile.output_types ?? modelCategories(profile.model_name, conn.model_protocol, profile.capabilities);
        if (!purposes.includes("video")) continue;
        options.push(inferVideoModelOption(profile, conn));
      }
      return options;
    },

    async listReferenceWorks(signal?: AbortSignal): Promise<VideoReferenceCandidate[]> {
      const [worksRes, historyRes] = await Promise.all([
        imageApi.works(signal),
        imageApi.history({ limit: 24, status: "done", signal }),
      ]);
      const result: VideoReferenceCandidate[] = [];
      const seenAssetIds = new Set<string>();
      for (const work of worksRes.items) {
        seenAssetIds.add(work.asset.id);
        result.push({
          id: `work-${work.id}`,
          label: work.asset.original_filename,
          width: work.asset.width || 1280,
          height: work.asset.height || 720,
          source: "works",
          loadThumb: sig => imageApi.workThumbnail(work.id, sig),
          loadOriginal: sig => imageApi.workFile(work.id, sig),
        });
      }
      for (const task of historyRes.items) {
        for (const asset of task.assets) {
          if (asset.kind !== "image" || seenAssetIds.has(asset.id)) continue;
          seenAssetIds.add(asset.id);
          result.push({
            id: `asset-${asset.id}`,
            label: asset.original_filename,
            width: asset.width || 1280,
            height: asset.height || 720,
            source: "works",
            loadThumb: sig => imageApi.thumbnail(asset.id, sig),
            loadOriginal: sig => imageApi.assetFile(asset.id, sig),
          });
        }
      }
      return result;
    },

    async listReferenceLibrary(signal?: AbortSignal): Promise<VideoReferenceCandidate[]> {
      const sources = await fetchJson<LibrarySource[]>("/library/sources", { signal });
      return sources
        .filter(item => !item.trashed_at && item.file_available && item.mime_type.startsWith("image/"))
        .map(item => ({
          id: `lib-${item.id}`,
          label: item.title || item.original_filename,
          width: 1280,
          height: 720,
          source: "library" as const,
          loadThumb: sig => fetchBlob(`/library/sources/${item.id}/file`, sig),
          loadOriginal: sig => fetchBlob(`/library/sources/${item.id}/file`, sig),
        }));
    },

    async history({ offset, limit, q, mode, status, signal }: VideoHistoryQuery = {}): Promise<VideoHistoryResult> {
      const params = new URLSearchParams();
      if (offset != null) params.set("offset", String(offset));
      if (limit != null) params.set("limit", String(limit));
      if (q?.trim()) params.set("q", q.trim());
      if (mode) params.set("mode", mode);
      if (status) params.set("status", status);
      try {
        const res = await fetchJson<{ items: VideoTask[]; has_more: boolean }>(
          `/video-studio/history${params.size ? `?${params}` : ""}`,
          { signal },
        );
        return { ...res, serviceReady: true };
      } catch (error) {
        if (error instanceof ApiError && [404, 405, 501].includes(error.status)) {
          return { items: [], has_more: false, serviceReady: false };
        }
        throw error;
      }
    },

    generate: (body: VideoGenerateRequest) =>
      fetchJson<VideoTask>("/video-studio/generate", jsonPost(body), GENERATION_TIMEOUT),

    task: (id: string, signal?: AbortSignal) =>
      fetchJson<VideoTask>(`/video-studio/tasks/${encodeURIComponent(id)}`, { signal }),

    cancel: (id: string) =>
      fetchJson<VideoTask>(`/video-studio/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" }),

    archive: (id: string) =>
      fetchJson<{ id: string }>(`/video-studio/works/${encodeURIComponent(id)}`, { method: "POST" }),

    remove: (id: string) =>
      fetchJson<void>(`/video-studio/tasks/${encodeURIComponent(id)}`, { method: "DELETE" }),

    videoFile: (id: string, signal?: AbortSignal) =>
      fetchBlob(`/video-studio/tasks/${encodeURIComponent(id)}/file`, signal),

    thumbnail: (id: string, signal?: AbortSignal) =>
      fetchBlob(`/video-studio/tasks/${encodeURIComponent(id)}/thumbnail`, signal),
  };
}

export type VideoStudioApi = ReturnType<typeof createVideoStudioApi>;
