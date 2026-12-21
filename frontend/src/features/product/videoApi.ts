import { createApiClient, fetchWithTimeout } from "../../api/client";
import { sessionHeaders } from "../../api/sessionHeaders";

type Client = ReturnType<typeof createApiClient>;

/** 模型实际支持的一组视频参数。 */
export type VideoVariant = {
  mode: "text" | "image" | "video";
  duration: number;
  ratio: string;
  resolution: string;
};

/** 视频任务的历史记录和关联产物。 */
export type VideoTask = VideoVariant & {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
  prompt: string;
  profile_id: string;
  model_name: string;
  created_at: string;
  error: string;
  artifact_id: string | null;
  version: number;
  filename: string;
  retryable: boolean;
};

/** 用当前会话读取视频生成历史，请求失败时抛出接口错误。 */
export function getVideoHistory(client: Client, signal?: AbortSignal) {
  return client<{ items: VideoTask[] }>("/video-studio/history", { signal });
}

/** 读取指定版本的视频文件，返回可预览或下载的 Blob，失败时抛出错误。 */
export async function getVideoFile(apiBase: string, accessToken: string, artifactId: string, version: number, signal?: AbortSignal) {
  const response = await fetchWithTimeout(`${apiBase}/artifacts/${encodeURIComponent(artifactId)}/versions/${version}/file`, {
    headers: sessionHeaders(apiBase, accessToken), signal, cache: "no-store",
  });
  if (!response.ok) throw new Error("视频加载失败，请重试。");
  return response.blob();
}

/** 按生成任务 ID 读取当前会话可访问的缩略图，失败时抛出错误。 */
export async function getVideoThumbnail(apiBase: string, accessToken: string, taskId: string, signal?: AbortSignal) {
  const response = await fetchWithTimeout(`${apiBase}/video-studio/tasks/${encodeURIComponent(taskId)}/thumbnail`, {
    headers: sessionHeaders(apiBase, accessToken), signal, cache: "no-store",
  });
  if (!response.ok) throw new Error("视频封面暂不可用");
  return response.blob();
}

/** 创建当前会话的视频接口，各方法返回服务端结果，失败时抛出接口错误。 */
export function createVideoApi(apiBase: string, accessToken: string) {
  const client = createApiClient(apiBase, accessToken);
  return {
    options: (signal: AbortSignal) => client<{
      models: { profile_id: string; provider: string; model_name: string; variants: VideoVariant[] }[];
      default_profile_id: string | null;
    }>("/video-studio/options", { signal }),
    history: (signal: AbortSignal) => getVideoHistory(client, signal),
    generate: (variant: VideoVariant, profile_id: string, prompt: string, file: File | null, idempotency_key: string) => {
      const body = new FormData();
      for (const [key, value] of Object.entries({ ...variant, profile_id, prompt, idempotency_key })) body.set(key, String(value));
      if (file) body.set("file", file);
      return client<VideoTask>("/video-studio/generate", { method: "POST", body }, 120_000);
    },
    retry: (id: string, idempotency_key: string) => client<VideoTask>(`/video-studio/${encodeURIComponent(id)}/retry`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idempotency_key }),
    }),
    cancel: (id: string) => client(`/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
    file: (id: string, version: number, signal: AbortSignal) => getVideoFile(apiBase, accessToken, id, version, signal),
  };
}
