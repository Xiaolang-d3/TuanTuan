import { ApiError, createApiClient, fetchWithTimeout } from "../../api/client";
import { sessionHeaders } from "../../api/sessionHeaders";

export type VideoMode = "text-to-video" | "image-to-video";
export type VideoStatus = "draft" | "queued" | "preparing" | "generating" | "post_processing" | "ready" | "failed" | "cancelled" | "uncertain";
export type VideoAsset = { id: string; kind: "video" | "poster"; filename: string; mime_type: string; size_bytes: number; duration_seconds?: number | null };
export type VideoShot = { id: string; project_id: string; prompt: string; mode: VideoMode; profile_id: string | null; model_name: string; duration_seconds: number; resolution: string; aspect_ratio: string; status: VideoStatus; error: string; assets: VideoAsset[] };
export type VideoProject = { id: string; title: string; status: string; shots: VideoShot[]; created_at: string; updated_at: string };
export type VideoTask = { id: string; shot_id: string; status: VideoStatus; error: string; retry_count: number; prompt: string; mode: VideoMode; duration_seconds: number; resolution: string; aspect_ratio: string; video_asset_id: string | null; poster_asset_id: string | null; updated_at: string; created_at: string };
export type VideoOptions = { provider_configured: boolean; models: { id: string; name: string }[]; modes: VideoMode[]; durations: number[]; resolutions: string[] };
export type VideoShotInput = { prompt: string; mode: VideoMode; profile_id?: string | null; model_name: string; duration_seconds: number; resolution: string; aspect_ratio: string; reference_asset_id?: string | null };

const jsonBody = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export function createVideoStudioApi(apiBase: string, accessToken: string, fetchJson: ReturnType<typeof createApiClient>) {
  async function blob(path: string, signal?: AbortSignal): Promise<Blob> {
    const response = await fetchWithTimeout(`${apiBase}${path}`, { signal, headers: sessionHeaders(apiBase, accessToken), cache: "no-store" });
    if (!response.ok) throw new ApiError("无法读取视频媒体", response.status);
    return response.blob();
  }
  return {
    options: (signal?: AbortSignal) => fetchJson<VideoOptions>("/video-studio/options", { signal }),
    projects: (signal?: AbortSignal) => fetchJson<{ items: VideoProject[] }>("/video-studio/projects", { signal }),
    project: (id: string, signal?: AbortSignal) => fetchJson<VideoProject>(`/video-studio/projects/${encodeURIComponent(id)}`, { signal }),
    createProject: (title: string) => fetchJson<VideoProject>("/video-studio/projects", jsonBody({ title })),
    createShot: (projectId: string, body: VideoShotInput) => fetchJson<VideoShot>(`/video-studio/projects/${encodeURIComponent(projectId)}/shots`, jsonBody(body)),
    generate: (shotId: string, requestId: string) => fetchJson<{ id: string; status: VideoStatus }>("/video-studio/generate", jsonBody({ shot_id: shotId, request_id: requestId }), 90_000),
    history: (signal?: AbortSignal) => fetchJson<{ items: VideoTask[]; has_more: boolean }>("/video-studio/history?limit=30", { signal }),
    task: (id: string, signal?: AbortSignal) => fetchJson<VideoTask>(`/video-studio/tasks/${encodeURIComponent(id)}`, { signal }),
    completion: (id: string, signal?: AbortSignal) => fetchJson<VideoTask>(`/video-studio/tasks/${encodeURIComponent(id)}/completion`, { signal }),
    retry: (id: string) => fetchJson<VideoTask>(`/video-studio/tasks/${encodeURIComponent(id)}/retry`, jsonBody({})),
    cancel: (id: string) => fetchJson<VideoTask>(`/video-studio/tasks/${encodeURIComponent(id)}/cancel`, jsonBody({})),
    file: (id: string, signal?: AbortSignal) => blob(`/video-studio/assets/${encodeURIComponent(id)}/file`, signal),
    poster: (id: string, signal?: AbortSignal) => blob(`/video-studio/assets/${encodeURIComponent(id)}/poster`, signal),
  };
}

export type VideoStudioApi = ReturnType<typeof createVideoStudioApi>;
