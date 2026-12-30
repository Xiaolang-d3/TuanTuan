import { useEffect, useState } from "react";
import { useStudioBlob } from "./StudioMedia";
import { sessionHeaders, supportsCookieSession } from "../../api/sessionHeaders";

const script = "/works-video.js";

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
    const fail = () => {
      if (signal.aborted) return;
      controller.abort();
      setStream({ file });
    };
    const timeout = window.setTimeout(fail, 3000);
    controlVideo(service, signal).then(controlled => {
      if (signal.aborted) return;
      if (!controlled) return fail();
      // 只接收当前控制器和当前弹窗的请求，文件路径由本页确定。
      service.addEventListener("message", async event => {
        if (event.source !== service.controller || event.data?.type !== "works-range" || event.data.path !== path) return;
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
      }, { signal });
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
