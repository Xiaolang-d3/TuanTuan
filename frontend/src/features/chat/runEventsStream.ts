import { sessionHeaders } from "../../api/sessionHeaders";

/** 透传 SSE 响应流并记录最新的服务端事件序号 `id:`。 */
export function trackSseResponseSeq(response: Response, onSeq: (seq: number) => void): Response {
  if (!response.body || typeof TransformStream === "undefined") return response;
  const decoder = new TextDecoder();
  let remainder = "";
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      const combined = remainder + decoder.decode(chunk, { stream: true });
      const lines = combined.split("\n");
      remainder = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, "");
        if (!line.startsWith("id:")) continue;
        const seq = Number(line.slice(3).trim());
        if (Number.isInteger(seq) && seq > 0) onSeq(seq);
      }
    },
    flush() {
      const tail = (remainder + decoder.decode()).replace(/\r$/, "");
      if (tail.startsWith("id:")) {
        const seq = Number(tail.slice(3).trim());
        if (Number.isInteger(seq) && seq > 0) onSeq(seq);
      }
    },
  }));
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** 断线或重进正在运行的会话时订阅 `/agent/runs/{run_id}/events` 实时续接事件流。 */
export async function streamRunEvents(options: {
  apiBase: string;
  accessToken: string;
  runId: string;
  afterSeq: number;
  signal: AbortSignal;
  onOpen: () => void;
  onSeq: (seq: number) => void;
  onEvent: (event: Record<string, unknown>) => void;
}): Promise<"ended" | "unavailable"> {
  const afterSeq = Math.max(0, options.afterSeq);
  const headers: Record<string, string> = {
    ...sessionHeaders(options.apiBase, options.accessToken),
    Accept: "text/event-stream",
    ...(afterSeq > 0 ? { "Last-Event-ID": String(afterSeq) } : {}),
  };
  const response = await fetch(
    `${options.apiBase}/agent/runs/${encodeURIComponent(options.runId)}/events?after_seq=${afterSeq}`,
    { method: "GET", headers, signal: options.signal },
  );
  if (!response?.ok || !response.body) return "unavailable";
  options.onOpen();

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const processLines = (lines: string[]) => {
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, "");
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("id:")) {
        const seq = Number(line.slice(3).trim());
        if (Number.isInteger(seq) && seq > 0) options.onSeq(seq);
        continue;
      }
      if (!line.startsWith("data:")) continue;
      const jsonText = line.slice(5).trim();
      if (!jsonText) continue;
      try {
        const parsed = JSON.parse(jsonText) as unknown;
        if (parsed && typeof parsed === "object") {
          options.onEvent(parsed as Record<string, unknown>);
        }
      } catch {
        // 忽略偶发非 JSON 行，避免中断后续有效帧。
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    processLines(lines);
  }
  buffer += decoder.decode();
  if (buffer) processLines(buffer.split("\n"));
  return "ended";
}
