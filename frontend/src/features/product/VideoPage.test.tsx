import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VideoPage } from "./ProductPages";
import type { VideoTask } from "./videoApi";
import { downloadBlob } from "../chat/result-files";

vi.mock("../chat/result-files", () => ({ downloadBlob: vi.fn() }));
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const task: VideoTask = {
  id: "job", profile_id: "v", model_name: "gen4.5", prompt: "海边", mode: "text", ratio: "16:9", duration: 5,
  resolution: "720p", status: "queued", created_at: "2026-12-03", error: "", retryable: false,
  artifact_id: null, version: 1, filename: "",
};
const options = {
  models: [
    { profile_id: "other", provider: "runway", model_name: "klingO3_pro", variants: [
      { mode: "video", duration: 0, ratio: "source", resolution: "1080p" },
    ] },
    { profile_id: "v", provider: "runway", model_name: "gen4.5", variants: [
      { mode: "text", duration: 5, ratio: "16:9", resolution: "720p" },
      { mode: "text", duration: 8, ratio: "9:16", resolution: "1080p" },
      { mode: "image", duration: 5, ratio: "16:9", resolution: "720p" },
    ] },
  ], default_profile_id: "v",
};

function open(items: VideoTask[] = [], jobId?: string) {
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:preview", revokeObjectURL }));
  const writes: { path: string; body?: BodyInit | null }[] = [];
  const fetchMock = vi.fn(async (path: string, init: RequestInit) => {
    if (path.endsWith("/options")) return Response.json(options);
    if (path.endsWith("/history")) return Response.json({ items });
    if (path.endsWith("/file")) return new Response(new Blob(["movie"], { type: "video/mp4" }));
    writes.push({ path, body: init.body });
    items = path.endsWith("/cancel") ? [{ ...task, status: "cancelled" }] : [task];
    return Response.json(items[0]);
  });
  vi.stubGlobal("fetch", fetchMock);
  const page = render(<VideoPage apiBase="/api" accessToken="" ready jobId={jobId} onOpenSettings={vi.fn()} />);
  return { writes, fetchMock, revokeObjectURL, page };
}

it("submits supported combinations directly and stops tracking the queued job", async () => {
  const { writes } = open();
  const submit = await screen.findByRole("button", { name: "生成视频" });
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByLabelText("视频描述"), { target: { value: " 海边 " } });
  fireEvent.change(screen.getByLabelText("时长"), { target: { value: "8" } });
  expect(screen.getByLabelText("画幅")).toHaveValue("9:16");
  expect(screen.getByLabelText("分辨率")).toHaveValue("1080p");
  fireEvent.click(submit);
  expect(await screen.findByRole("progressbar")).toBeVisible();
  expect(writes[0].path).toBe("/api/video-studio/generate");
  expect(Object.fromEntries(writes[0].body as FormData)).toEqual({
    duration: "8", ratio: "9:16", resolution: "1080p", profile_id: "v", prompt: "海边", mode: "text", idempotency_key: expect.any(String),
  });
  fireEvent.click(screen.getByRole("button", { name: "停止跟踪" }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("已停止跟踪"));
  expect(writes[1].path).toBe("/api/jobs/job/cancel");
});

it("rejects unsupported files, previews pasted images, and clears source on model change before MP4 drop", async () => {
  const { writes, revokeObjectURL } = open();
  const prompt = await screen.findByLabelText("视频描述");
  fireEvent.change(prompt, { target: { value: "海边" } });
  fireEvent.change(screen.getByLabelText("生成方式"), { target: { value: "image" } });
  const submit = screen.getByRole("button", { name: "生成视频" });
  const clip = new File(["movie"], "source.mp4", { type: "video/mp4" });
  fireEvent.drop(prompt, { dataTransfer: { files: [clip] } });
  expect(screen.getByRole("alert")).toHaveTextContent("10 MB");
  expect(submit).toBeDisabled();
  fireEvent.paste(prompt, { clipboardData: { files: [new File(["img"], "source.png", { type: "image/png" })] } });
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:preview");
  expect(submit).toBeEnabled();
  fireEvent.change(screen.getByLabelText("视频模型"), { target: { value: "other" } });
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  expect(submit).toBeDisabled();
  expect(screen.getByText(/视频最长 10 秒/)).toBeVisible();
  fireEvent.drop(prompt, { dataTransfer: { files: [clip] } });
  fireEvent.click(submit);
  await screen.findByRole("progressbar");
  const body = writes[0].body as FormData;
  expect(body.get("mode")).toBe("video");
  expect(body.get("duration")).toBe("0");
  expect(body.get("file")).toHaveProperty("name", "source.mp4");
});

it("keeps the idempotency key when the response is lost and the same request is resubmitted", async () => {
  const { fetchMock, writes } = open();
  const submit = await screen.findByRole("button", { name: "生成视频" });
  fireEvent.change(screen.getByLabelText("视频描述"), { target: { value: "海边" } });
  fetchMock.mockRejectedValueOnce(new Error("请求超时"));
  fireEvent.click(submit);
  expect(await screen.findByRole("alert")).toHaveTextContent("请求超时");
  const first = fetchMock.mock.calls.find(([path]) => path.endsWith("/generate"))![1].body as FormData;
  fireEvent.click(submit);
  await screen.findByRole("progressbar");
  expect((writes[0].body as FormData).get("idempotency_key")).toEqual(first.get("idempotency_key"));
});

it("polls active tasks and stops when they reach a terminal status", async () => {
  vi.useFakeTimers();
  const items = [{ ...task }];
  const { fetchMock } = open(items);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByRole("progressbar")).toBeVisible();
  items[0].status = "failed";
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(screen.getByRole("status")).toHaveTextContent("生成失败");
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(fetchMock.mock.calls.filter(([path]) => path.endsWith("/history"))).toHaveLength(2);
});

it("previews and downloads the linked artifact, and only retries confirmed failures", async () => {
  const { writes, fetchMock, page, revokeObjectURL } = open([
    { ...task, status: "failed", retryable: true, error: "生成超时" },
    { ...task, id: "unknown", prompt: "山间", status: "interrupted" },
    { ...task, id: "done", status: "succeeded", artifact_id: "artifact", version: 2, filename: "海边.mp4" },
  ], "done");
  expect(await screen.findByLabelText("生成的视频")).toHaveAttribute("controls");
  expect(fetchMock).toHaveBeenCalledWith("/api/artifacts/artifact/versions/2/file", expect.objectContaining({ cache: "no-store" }));
  fireEvent.click(screen.getByRole("button", { name: "下载视频" }));
  expect(downloadBlob).toHaveBeenCalledWith(expect.anything(), "海边.mp4");
  fireEvent.click(screen.getByRole("button", { name: /山间/ }));
  expect(screen.getByText(/提交结果未知/)).toBeVisible();
  expect(screen.queryByText("重试生成")).toBeNull();
  expect(revokeObjectURL).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: /生成失败/ }));
  fireEvent.click(screen.getByText("重试生成"));
  await screen.findByRole("progressbar");
  expect(writes[0].path).toBe("/api/video-studio/job/retry");
  expect(JSON.parse(String(writes[0].body))).toEqual({ idempotency_key: expect.any(String) });
  page.unmount();
});
