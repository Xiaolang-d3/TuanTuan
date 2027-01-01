import { useEffect, useState } from "react";
import { useStudioBlob } from "./StudioMedia";
import { sessionHeaders, supportsCookieSession } from "../../api/sessionHeaders";

const script = "/works-video.js";
const streams = new Map<string, (event: MessageEvent) => void>();
const listening = new WeakSet<ServiceWorkerContainer>();

// 常驻一个监听器分发请求。播放器关闭后，浏览器仍会为已移除的 video 反复重试 Range 请求，
// 未登记的地址立即回复失败，否则 Worker 每次都要空等 15 秒超时。
function listen(service: ServiceWorkerContainer) {
  if (listening.has(service)) return;
  listening.add(service);
  service.addEventListener("message", event => {
    if (event.source !== service.controller || event.data?.type !== "works-range") return;
    const handle = streams.get(event.data.path);
    if (handle) return handle(event);
    event.ports[0].postMessage(null);
  });
}

async function controlVideo(service: ServiceWorkerContainer, signal: AbortSignal) {
  const url = new URL(script, location.origin).href;
  const controlsPage = () => service.controller?.scriptURL === url;
  if (service.controller) return controlsPage();
  const registration = await service.getRegistration();
  const installed = registration?.installing ?? registration?.waiting ?? registration?.active;
  if (signal.aborted || (installed && installed.scriptURL !== url)) return false;
  await service.register(script);
  if (!service.controller && !signal.aborted) {
    await new Promise<void>(resolve => {
      const done = () => resolve();
      service.addEventListener("controllerchange", done, { once: true, signal });
      signal.addEventListener("abort", done, { once: true });
    });
  }
  return controlsPage();
}

/** 给原生播放器提供仅本标签页可用的流地址。注册失败、跨源或桌面端继续走原文件加载。 */
export function useWorkVideo(
  file: string | undefined, load: (path: string, signal?: AbortSignal) => Promise<Blob>, apiBase = "", accessToken = "",
) {
  const [stream, setStream] = useState<{ file: string; src?: string; onError?: () => void }>();
  const enabled = Boolean(file && navigator.serviceWorker && typeof crypto.randomUUID === "function" && supportsCookieSession(apiBase));
  useEffect(() => {
    setStream(undefined);
    if (!file || !enabled) return;
    const service = navigator.serviceWorker;
    const controller = new AbortController();
    const { signal } = controller;
    const path = `/works-video/${crypto.randomUUID()}`;
    signal.addEventListener("abort", () => streams.delete(path), { once: true });
    const fail = () => {
      if (signal.aborted) return;
      controller.abort();
      setStream({ file });
    };
    const timeout = window.setTimeout(fail, 3000);
    controlVideo(service, signal).then(controlled => {
      if (signal.aborted) return;
      if (!controlled) return fail();
      listen(service);
      // 只接收当前弹窗的请求，文件路径由本页确定。
      streams.set(path, async event => {
        const port = event.ports[0];
        const headers = sessionHeaders(apiBase, accessToken);
        if (event.data.range) headers.Range = event.data.range;
        try {
          const response = await fetch(`${apiBase}${file}`, { signal, headers, cache: "no-store", mode: "same-origin" });
          if (!response.ok || !response.body) return port.postMessage(null);
          const metadata: Record<string, string> = { "cache-control": "no-store" };
          for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
            const value = response.headers.get(name);
            if (value) metadata[name] = value;
          }
          // 转移流而不等待整个视频下载，浏览器拖动进度条时会发起新的 Range 请求。
          port.postMessage({ body: response.body, status: response.status, headers: metadata }, [response.body]);
        } catch {
          port.postMessage(null);
          fail();
        }
      });
      setStream({ file, src: path, onError: fail });
    }).catch(fail).finally(() => window.clearTimeout(timeout));
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [apiBase, accessToken, file, enabled]);
  const current = enabled && stream?.file === file ? stream : undefined;
  const fallback = useStudioBlob(!enabled || (current && !current.src) ? file : undefined, load);
  return { ...fallback, src: current?.src ?? fallback.file?.url, onError: current?.onError };
}
