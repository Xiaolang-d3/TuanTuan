export type DesktopRuntimeConfig = { apiBase?: string | null; startupError?: string | null };

declare global {
  interface Window {
    __TAURI__?: { core?: { invoke: <T>(command: string) => Promise<T> } };
  }
}

/**
 * 在非 Tauri 环境下同步解析 API 根路径；若需通过桌面端 IPC 异步读取则返回 null。
 *
 * @returns 已就绪的运行时配置；存在 Tauri IPC 时返回 null。
 */
export function resolveApiBaseSync(): DesktopRuntimeConfig | null {
  const desktopApiBase = import.meta.env.VITE_API_BASE?.trim();
  if (desktopApiBase) return { apiBase: desktopApiBase.replace(/\/$/, "") };
  if (window.__TAURI__?.core?.invoke) return null;
  // Bundled desktop must talk through Tauri; falling back to location.origin
  // (https://tauri.localhost) looks "started" but cannot reach the sidecar.
  if (window.location.protocol.startsWith("tauri") || /tauri\.localhost$/i.test(window.location.hostname)) {
    return { startupError: "桌面运行时未注入，请重新安装或从仓库重建 团团.app" };
  }
  return { apiBase: import.meta.env.DEV ? "/api" : window.location.origin };
}

/**
 * 解析运行时后端接口地址，Web 端直接返回同步结果，桌面端通过 Tauri IPC 获取。
 *
 * @returns 包含 apiBase 或 startupError 的运行时配置。
 */
export async function resolveApiBase(): Promise<DesktopRuntimeConfig> {
  const syncRuntime = resolveApiBaseSync();
  if (syncRuntime) return syncRuntime;
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return { startupError: "桌面运行时未注入，请重新安装或从仓库重建 团团.app" };
  try {
    const runtime = await invoke<DesktopRuntimeConfig>("desktop_runtime_config");
    if (runtime.startupError || !runtime.apiBase) return runtime;
    return runtime;
  } catch (reason) {
    const detail = reason instanceof Error ? reason.message : String(reason);
    return { startupError: `桌面运行时读取失败：${detail}` };
  }
}
