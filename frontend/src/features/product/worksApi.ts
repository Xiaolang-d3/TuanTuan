import { ApiError, fetchWithTimeout, type createApiClient } from "../../api/client";
import { sessionHeaders } from "../../api/sessionHeaders";
import type { ProjectKind } from "./projectsApi";

export type WorkKind = "image" | "presentation" | "video";
export type WorkSort = "newest" | "oldest" | "name" | "size";

export type WorkVersion = {
  key: string;
  asset_id: string;
  task_id: string | null;
  label: string;
  prompt: string;
  model_name: string;
  requested_size: string;
  width: number | null;
  height: number | null;
  size_bytes: number | null;
  created_at: string;
  thumbnail_path: string;
  preview_path?: string;
  file_path: string;
};

export type WorkSlide = {
  index: number;
  label: string;
  preview_path: string;
  display_path?: string;
  thumbnail_path?: string;
};

export type WorkProjectRef = {
  id: string;
  name: string;
};

export type WorkItem = {
  key: string;
  cover_key?: string | null;
  kind: WorkKind;
  origin: "archived" | "generated" | "record" | "library";
  title: string;
  filename: string;
  summary: string;
  model_name: string;
  requested_size: string;
  width: number | null;
  height: number | null;
  size_bytes: number | null;
  created_at: string;
  conversation_id: number | null;
  task_id: string | null;
  thumbnail_path: string | null;
  duration_sec?: number | null;
  download_path: string | null;
  starred: boolean;
  trashed_at: string | null;
  project_ref: { kind: ProjectKind; source_id: string } | null;
  projects: WorkProjectRef[];
  versions: WorkVersion[];
  slides: WorkSlide[];
};

export type WorksListResponse = {
  items: WorkItem[];
  total: number;
  has_more: boolean;
  counts: { image: number; presentation: number; video?: number; trash: number };
};

/** 作品列表查询，创建时间使用带时区的 ISO 时间，起点包含、终点不包含。 */
export type WorksQuery = {
  kind: WorkKind | "all";
  createdFrom?: string;
  createdTo?: string;
  q?: string;
  starred?: boolean;
  trashed?: boolean;
  sort?: WorkSort;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
};

/**
 * 创建统一作品模块 API 客户端，覆盖列表检索、版本详情、重命名、收藏、回收站及批量打包下载。
 */
export function createWorksApi(
  apiBase: string,
  accessToken: string,
  request: ReturnType<typeof createApiClient>,
) {
  const json = (method: "PATCH" | "POST", body?: unknown, signal?: AbortSignal): RequestInit => ({
    method,
    signal,
    ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });

  return {
    list({ kind, q, starred, trashed, sort, createdFrom, createdTo, limit, offset, signal }: WorksQuery) {
      const params = new URLSearchParams({ kind });
      if (q?.trim()) params.set("q", q.trim());
      if (starred) params.set("starred", "true");
      if (trashed) params.set("trashed", "true");
      if (sort) params.set("sort", sort);
      if (createdFrom) params.set("created_from", createdFrom);
      if (createdTo) params.set("created_to", createdTo);
      if (limit != null) params.set("limit", String(limit));
      if (offset != null) params.set("offset", String(offset));
      return request<WorksListResponse>(`/works?${params}`, { signal, cache: "no-store" });
    },
    item: (key: string, signal?: AbortSignal) =>
      request<WorkItem>(`/works/item/${encodeURIComponent(key)}`, { signal, cache: "no-store" }),
    patch: (key: string, payload: { title?: string; starred?: boolean; trashed?: boolean }, signal?: AbortSignal) =>
      request<WorkItem>(`/works/item/${encodeURIComponent(key)}`, json("PATCH", payload, signal)),
    purge: (key: string, signal?: AbortSignal) =>
      request<void>(`/works/item/${encodeURIComponent(key)}`, { method: "DELETE", signal }),
    setCover: (workKey: string, versionKey: string, signal?: AbortSignal) =>
      request<WorkItem>(`/works/item/${encodeURIComponent(workKey)}/cover`, json("POST", { version_key: versionKey }, signal)),
    deleteVersion: (versionKey: string, signal?: AbortSignal) =>
      request<WorkItem>(`/works/version/${encodeURIComponent(versionKey)}`, { method: "DELETE", signal }),
    async exportPdf(workKey: string, signal?: AbortSignal): Promise<Blob> {
      const response = await fetchWithTimeout(`${apiBase}/works/item/${encodeURIComponent(workKey)}/pdf`, {
        signal,
        cache: "no-store",
        headers: sessionHeaders(apiBase, accessToken),
      });
      if (!response.ok) {
        throw new ApiError("无法导出 PDF，请稍后重试。", response.status);
      }
      return response.blob();
    },
    batchTrash: (keys: string[], trashed: boolean, signal?: AbortSignal) =>
      request<{ updated: string[] }>("/works/batch/trash", json("POST", { keys, trashed }, signal)),
    emptyTrash: (signal?: AbortSignal) =>
      request<{ purged: number }>("/works/trash/empty", json("POST", undefined, signal)),
    async batchDownload(keys: string[], signal?: AbortSignal): Promise<Blob> {
      const response = await fetchWithTimeout(`${apiBase}/works/batch/download`, {
        method: "POST",
        signal,
        cache: "no-store",
        headers: { ...sessionHeaders(apiBase, accessToken), "Content-Type": "application/json" },
        body: JSON.stringify({ keys }),
      });
      if (!response.ok) {
        throw new ApiError("无法打包下载所选作品，请稍后重试。", response.status);
      }
      return response.blob();
    },
    async blob(path: string, signal?: AbortSignal): Promise<Blob> {
      const response = await fetchWithTimeout(`${apiBase}${path}`, {
        signal,
        cache: "no-store",
        headers: sessionHeaders(apiBase, accessToken),
      });
      if (!response.ok) {
        throw new ApiError(response.status === 404 ? "找不到该作品文件" : `无法读取文件（${response.status}）`, response.status);
      }
      return response.blob();
    },
  };
}

export type WorksApi = ReturnType<typeof createWorksApi>;

/** 生成沿用用户自定义标题且保留合法扩展名的下载文件名。 */
export function downloadFilename(title: string, originalFilename: string, fallbackExt = "", forcedExt = ""): string {
  const cleanTitle = title.trim();
  const cleanOriginal = originalFilename.trim() || "work";
  const extMatch = /\.([a-z0-9]{1,8})$/i.exec(cleanOriginal);
  const ext = forcedExt || (extMatch ? `.${extMatch[1]}` : fallbackExt);
  if (!cleanTitle) {
    if (!forcedExt) return cleanOriginal;
    const stem = cleanOriginal.replace(/\.[a-z0-9]{1,8}$/i, "") || "work";
    return `${stem}${forcedExt}`;
  }
  const base = forcedExt && extMatch && cleanTitle.toLowerCase().endsWith(`.${extMatch[1].toLowerCase()}`)
    ? cleanTitle.slice(0, -(extMatch[1].length + 1))
    : cleanTitle;
  if (ext && base.toLowerCase().endsWith(ext.toLowerCase())) return base;
  return `${base}${ext}`;
}
