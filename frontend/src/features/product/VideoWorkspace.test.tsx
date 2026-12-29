import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Toast } from "@base-ui/react/toast";
import { ApiError } from "../../api/client";
import { Feedback } from "../../components/ui/Feedback";
import { aspectRatioFromDimensions, createVideoStudioApi, estimateGenerationCostUsd, failureHint, formatCreatedAt, inferVideoModelOption, type VideoModelOption, type VideoReferenceCandidate, type VideoStudioApi, type VideoTask } from "./videoStudioApi";
import { VideoWorkspace } from "./VideoWorkspace";

const SAMPLE_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function samplePngBlob(): Blob {
  const raw = atob(SAMPLE_PNG_BASE64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: "image/png" });
}

function makeModels(): VideoModelOption[] {
  return [
    inferVideoModelOption(
      { id: "p-veo", connection_id: "c-ext", model_name: "veo-3.1", enabled: true, revision: 1 },
      { id: "c-ext", name: "Google Veo", model_base_url: "https://generativelanguage.googleapis.com/v1beta", model_protocol: "gemini", api_key_configured: true, enabled: true, revision: 1 },
    ),
    inferVideoModelOption(
      { id: "p-wan", connection_id: "c-local", model_name: "wan2.2", enabled: true, revision: 1 },
      { id: "c-local", name: "本地自建服务", model_base_url: "http://127.0.0.1:8080/v1", model_protocol: "openai", api_key_configured: true, enabled: true, revision: 1 },
    ),
  ];
}

function makeTasks(): VideoTask[] {
  return [
    {
      id: "task-1",
      mode: "text_to_video",
      prompt: "雨夜霓虹街道慢推镜头，电影浅景深。",
      status: "done",
      progress: 100,
      elapsedSec: 52,
      createdAt: "2026-12-16T18:20:00+08:00",
      durationSec: 5,
      aspectRatio: "16:9",
      resolution: "1080p",
      withAudio: true,
      modelId: "p-veo",
      modelName: "veo-3.1",
      serviceName: "Google Veo",
    },
    {
      id: "task-2",
      mode: "image_to_video",
      prompt: "缓慢推镜，小狐狸在雨后森林里轻轻抬头。",
      status: "done",
      progress: 100,
      elapsedSec: 64,
      createdAt: "2026-12-16T17:40:00+08:00",
      durationSec: 5,
      aspectRatio: "9:16",
      resolution: "1080p",
      withAudio: false,
      modelId: "p-veo",
      modelName: "veo-3.1",
      serviceName: "Google Veo",
      firstFrame: {
        id: "ref-fox",
        label: "小狐狸.png",
        url: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
        width: 720,
        height: 1280,
        source: "works",
      },
      lastFrame: {
        id: "ref-fox-end",
        label: "小狐狸尾帧.png",
        url: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
        width: 720,
        height: 1280,
        source: "works",
      },
      archived: true,
    },
    {
      id: "task-3",
      mode: "text_to_video",
      prompt: "高空俯拍海岸礁石与翻涌海浪。",
      status: "failed",
      progress: 35,
      elapsedSec: 28,
      createdAt: "2026-12-16T16:10:00+08:00",
      durationSec: 8,
      aspectRatio: "16:9",
      resolution: "1080p",
      withAudio: true,
      modelId: "p-veo",
      modelName: "veo-3.1",
      serviceName: "Google Veo",
      error: "上游任务执行失败",
    },
    {
      id: "task-4",
      mode: "text_to_video",
      prompt: "微距水滴在叶片上颤动。",
      status: "uncertain",
      progress: 80,
      elapsedSec: 75,
      createdAt: "2026-12-16T15:00:00+08:00",
      durationSec: 4,
      aspectRatio: "1:1",
      resolution: "720p",
      withAudio: false,
      modelId: "p-wan",
      modelName: "wan2.2",
      serviceName: "本地自建服务",
      error: "结果待确认",
    },
  ];
}

function makeFakeApi(overrides: Partial<VideoStudioApi> = {}): VideoStudioApi {
  const initialTasks = makeTasks();
  const refCandidate: VideoReferenceCandidate = {
    id: "work-1",
    label: "竖屏狐狸参考.png",
    width: 720,
    height: 1280,
    source: "works",
    loadThumb: vi.fn().mockResolvedValue(samplePngBlob()),
    loadOriginal: vi.fn().mockResolvedValue(samplePngBlob()),
  };
  return {
    listModels: vi.fn().mockResolvedValue(makeModels()),
    preview: vi.fn().mockResolvedValue({
      purpose: "video",
      eligible: true,
      profile_id: "p-veo",
      connection_id: "c-ext",
      model_name: "veo-3.1",
      reason: "explicit_profile",
    }),
    listReferenceWorks: vi.fn().mockResolvedValue([refCandidate]),
    listReferenceLibrary: vi.fn().mockResolvedValue([]),
    history: vi.fn().mockImplementation(async ({ q, mode, status } = {}) => ({
      items: initialTasks.filter(item => {
        if (mode && item.mode !== mode) return false;
        if (status && item.status !== status) return false;
        if (q && !item.prompt.includes(q) && !item.modelName.includes(q)) return false;
        return true;
      }),
      has_more: false,
      serviceReady: true,
    })),
    generate: vi.fn().mockImplementation(async req => ({
      id: req.request_id,
      mode: req.mode,
      prompt: req.prompt,
      status: "queued",
      progress: 0,
      elapsedSec: 0,
      createdAt: "2026-12-16T22:00:00+08:00",
      durationSec: req.duration_sec,
      aspectRatio: req.aspect_ratio,
      resolution: req.resolution,
      withAudio: req.with_audio,
      modelId: req.profile_id,
      modelName: req.profile_id === "p-wan" ? "wan2.2" : "veo-3.1",
      serviceName: req.profile_id === "p-wan" ? "本地自建服务" : "Google Veo",
      parentTaskId: req.parent_task_id,
    })),
    task: vi.fn().mockImplementation(async id => ({
      ...initialTasks[0],
      id,
      status: "done",
      progress: 100,
    })),
    cancel: vi.fn().mockImplementation(async id => ({
      ...initialTasks[0],
      id,
      status: "cancelled",
      error: "用户已主动取消",
    })),
    archive: vi.fn().mockResolvedValue({ id: "archived-1" }),
    remove: vi.fn().mockResolvedValue(undefined),
    videoFile: vi.fn().mockResolvedValue(new Blob(["mp4"], { type: "video/mp4" })),
    thumbnail: vi.fn().mockResolvedValue(samplePngBlob()),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  Reflect.deleteProperty(document, "hidden");
  document.title = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("VideoWorkspace", () => {
  it("shares the canvas, prompt and selected clip across studio and cinema", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:film", revokeObjectURL: vi.fn() }));
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const { container } = render(<VideoWorkspace api={makeFakeApi()} enabled onOpenSettings={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "切换镜头 2" }));
    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "保留这段描述" } });
    await waitFor(() => expect(container.querySelector(".vu-canvas video")).toBeInTheDocument());
    const film = container.querySelector(".vu-canvas video")!;
    fireEvent.click(screen.getByRole("button", { name: "影院审片" }));
    expect(container.querySelector(".vu-canvas video")).toBe(film);
    expect(screen.getByRole("button", { name: "切换镜头 2" })).toHaveAttribute("aria-current", "true");
    fireEvent.click(screen.getByRole("button", { name: "编辑镜头" }));
    const drawer = await screen.findByRole("dialog", { name: "编辑镜头" });
    expect(within(drawer).getByLabelText("视频画面描述")).toHaveValue("保留这段描述");
    fireEvent.click(within(drawer).getByRole("button", { name: "收起创作参数" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "专业创作" }));
    expect(screen.getByLabelText("视频画面描述")).toHaveValue("保留这段描述");
  });

  it("compares only completed clips and adopts a real selection without generating", async () => {
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "版本对比" }));
    const compare = within(await screen.findByRole("dialog", { name: "版本对比" }));
    expect(within(compare.getByLabelText("B 片段")).getAllByRole("option")).toHaveLength(2);
    fireEvent.click(compare.getByRole("button", { name: "滑动" }));
    fireEvent.change(compare.getByLabelText("滑动分界"), { target: { value: "25" } });
    expect(compare.getByLabelText("滑动分界")).toHaveValue("25");
    fireEvent.click(compare.getByRole("button", { name: "参数差异" }));
    expect(compare.getByRole("table")).toHaveTextContent("描述");
    fireEvent.click(compare.getByRole("button", { name: "左右" }));
    fireEvent.click(compare.getByRole("button", { name: /镜头 2 ·/ }));
    fireEvent.click(compare.getByRole("button", { name: "采用镜头 2" }));
    expect(screen.getByRole("button", { name: "切换镜头 2" })).toHaveAttribute("aria-current", "true");
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("keeps a single real clip in the comparison empty state", async () => {
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [makeTasks()[0]], serviceReady: true, has_more: false }) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "版本对比" }));
    expect(await screen.findByText(/只有一条可播放的视频/)).toBeInTheDocument();
    expect(screen.queryByLabelText("B 片段")).toBeNull();
  });

  it("keeps hover silent but lets historical videos play audio regardless of generation settings", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:media", revokeObjectURL: vi.fn() }));
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    render(<VideoWorkspace api={makeFakeApi()} enabled onOpenSettings={vi.fn()} />);
    const card = await screen.findByRole("button", { name: /查看 缓慢推镜/ });
    fireEvent.mouseEnter(card.querySelector(".video-card-preview")!);
    await waitFor(() => expect(card.querySelector("video")?.muted).toBe(true));
    fireEvent.click(card);
    const dialog = screen.getByRole("dialog", { name: "视频详情" });
    await waitFor(() => expect(dialog.querySelector("video")?.muted).toBe(false));
    const video = dialog.querySelector("video")!;
    fireEvent.click(within(dialog).getByRole("button", { name: "静音" }));
    expect(video.muted).toBe(true);
    fireEvent.keyDown(within(dialog).getByLabelText("播放进度"), { key: "M" });
    expect(video.muted).toBe(false);
    Object.defineProperty(video, "audioTracks", { value: undefined });
    Object.defineProperty(video, "webkitAudioDecodedByteCount", { value: 0, configurable: true });
    fireEvent.loadedMetadata(video);
    expect(within(dialog).getByText("未知")).toBeInTheDocument();
    Object.defineProperty(video, "webkitAudioDecodedByteCount", { value: 32 });
    fireEvent.timeUpdate(video);
    expect(within(dialog).getByText("有音轨")).toBeInTheDocument();
  });

  it("allows manual playback when the browser blocks audible autoplay", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:media", revokeObjectURL: vi.fn() }));
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue()
      .mockRejectedValueOnce(new DOMException("Autoplay blocked", "NotAllowedError"));
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    render(<VideoWorkspace api={makeFakeApi()} enabled onOpenSettings={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /查看 缓慢推镜/ }));
    const dialog = screen.getByRole("dialog", { name: "视频详情" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "播放视频" }));
    expect(play).toHaveBeenCalledTimes(2);
    expect(dialog.querySelector("video")?.muted).toBe(false);
  });

  it("opens a linked task outside the first history page and handles a missing link", async () => {
    const api = makeFakeApi();
    const props = { api, enabled: true, onOpenSettings: vi.fn() };
    const view = render(<VideoWorkspace {...props} initialTaskId="old" />);
    expect(await screen.findByRole("dialog", { name: "视频详情" })).toBeInTheDocument();
    expect(api.task).toHaveBeenCalledWith("old", expect.any(AbortSignal));
    vi.mocked(api.task).mockRejectedValueOnce(new Error("任务不存在"));
    view.rerender(<VideoWorkspace {...props} initialTaskId="missing" />);
    expect(await screen.findByText(/无法打开视频任务/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("validates Runway MP4 metadata and confirms the reference video before sending", async () => {
    const model: VideoModelOption = {
      ...makeModels()[0], name: "video-editor", serviceName: "Runway", supportsReferenceVideo: true,
      modes: ["image_to_video"], durations: [5], aspectRatios: ["16:9"], resolutions: ["1080p"],
      supportsAudio: false, supportsEndFrame: false,
    };
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    const input = await screen.findByLabelText("上传参考视频");
    expect(screen.queryByLabelText("视频画幅")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("调整视频参数")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "把天空改成星空" } });
    const submit = screen.getByRole("button", { name: "生成视频" });
    const select = (file: File) => fireEvent.change(input, { target: { files: [file] } });
    select(new File(["png"], "still.png", { type: "image/png" }));
    expect(await screen.findByText("参考视频仅支持 MP4 格式。")).toBeInTheDocument();
    const clip = new File(["mp4"], "clip.mp4", { type: "video/mp4" });
    select(Object.defineProperty(new File([], "large.mp4", { type: "video/mp4" }), "size", { value: 32 * 1024 * 1024 + 1 }));
    expect(await screen.findByText("参考视频不能超过 32 MiB。")).toBeInTheDocument();
    const duration = vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(10.1);
    const width = vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(719);
    vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(3840);
    vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("loadedmetadata"));
    });
    select(clip);
    expect(await screen.findByText("参考视频时长须在 10 秒以内。")).toBeInTheDocument();
    duration.mockReturnValue(10);
    select(clip);
    expect(await screen.findByText("参考视频宽高须各为 720–3840 像素。")).toBeInTheDocument();
    width.mockReturnValue(720);
    select(clip);
    const confirm = await screen.findByRole("checkbox", { name: /参考视频发送到「Runway」/ });
    expect(submit).toBeDisabled();
    fireEvent.click(confirm);
    fireEvent.click(submit);
    expect(api.generate).toHaveBeenCalledWith(expect.objectContaining({
      reference_video: "data:video/mp4;base64,bXA0", mode: "image_to_video", confirm_data_boundary: true,
    }));
    expect(vi.mocked(api.generate).mock.calls[0][0]).not.toHaveProperty("first_frame");
    expect(sessionStorage.getItem("tuantuan:video-studio:draft:default")).not.toContain("data:video");
    await screen.findByText(`已提交「${model.name}」视频任务。`);
  });

  it("uses first-frame aspect ratio for direct Kling image generation", async () => {
    const model = { ...makeModels()[0], name: "kling-v2-6", fixedParameters: true };
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByLabelText("视频模型");
    fireEvent.click(screen.getByRole("tab", { name: "图生视频" }));
    expect(screen.queryByLabelText("视频画幅")).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("调整视频参数"));
    await screen.findByLabelText("移动端视频时长");
    expect(screen.queryByLabelText("移动端视频画幅")).not.toBeInTheDocument();
  });

  it("shows model onboarding when no video models are configured", async () => {
    const api = makeFakeApi({
      listModels: vi.fn().mockResolvedValue([]),
      preview: vi.fn().mockResolvedValue({
        purpose: "video",
        eligible: false,
        profile_id: null,
        connection_id: null,
        model_name: null,
        reason: "视频生成接口暂未接入",
      }),
      history: vi.fn().mockResolvedValue({ items: [], has_more: false, serviceReady: false }),
    });
    const onOpenSettings = vi.fn();
    render(<VideoWorkspace api={api} enabled onOpenSettings={onOpenSettings} />);

    expect(await screen.findByRole("heading", { name: "尚未配置视频模型" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "生成视频" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "配置视频模型" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("disables submission honestly when models exist but backend execution is not ready", async () => {
    const api = makeFakeApi({
      preview: vi.fn().mockResolvedValue({
        purpose: "video",
        eligible: false,
        profile_id: null,
        connection_id: null,
        model_name: null,
        reason: "视频生成接口暂未接入",
        error: "视频生成接口暂未接入",
      }),
      history: vi.fn().mockResolvedValue({ items: [], has_more: false, serviceReady: false }),
    });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);

    expect(await screen.findByText(/视频生成后端接口暂未接入/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "测试草稿" } });
    expect(screen.getByRole("button", { name: "生成视频" })).toBeDisabled();
  });

  it("loads history, filters via API, switches gallery layout, and adapts model controls", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn().mockReturnValue("blob:thumb"), revokeObjectURL: vi.fn() }));
    const api = makeFakeApi();
    const { container } = render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);

    expect(await screen.findByText(/雨夜霓虹街道慢推镜头/)).toBeInTheDocument();
    expect(container.querySelector(".video-card-backdrop")).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole("group", { name: "画廊视图" })).getByRole("button", { name: "原比例" }));
    expect(container.querySelector('.video-card-cover[data-aspect="9:16"]')).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.click(within(await screen.findByRole("group", { name: "创作模式" })).getByRole("button", { name: "图生视频" }));
    expect(screen.getByRole("button", { name: "筛选，已启用 1 项" })).toBeInTheDocument();
    await waitFor(() => expect(api.history).toHaveBeenCalledWith(expect.objectContaining({ mode: "image_to_video" })));
    expect(screen.queryByText(/雨夜霓虹街道慢推镜头/)).not.toBeInTheDocument();

    // 切换为本地免费模型 Wan 2.2，应自动切回文生视频并显示本地免费。
    fireEvent.change(screen.getByLabelText("视频模型"), { target: { value: "p-wan" } });
    expect(screen.queryByRole("switch", { name: "原生音频" })).not.toBeInTheDocument();
    expect(screen.getByText(/本地免费/)).toBeInTheDocument();
  });

  it("supports style presets, directional AI enhancement with undo, and draft persistence", async () => {
    const api = makeFakeApi();
    const first = render(<VideoWorkspace api={api} enabled accountKey="user-1" onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);

    fireEvent.click(screen.getByRole("button", { name: "选择视频风格预设" }));
    fireEvent.click(screen.getByRole("radio", { name: /产品广告/ }));
    expect(screen.getByRole("button", { name: "选择视频风格预设" })).toHaveTextContent("风格 · 产品广告");

    const textarea = screen.getByLabelText("视频画面描述");
    fireEvent.change(textarea, { target: { value: "玻璃气泡水特写" } });
    fireEvent.click(screen.getByRole("button", { name: "选择润色方向" }));
    fireEvent.click(screen.getByRole("button", { name: /补全环境音效/ }));
    expect((textarea as HTMLTextAreaElement).value).toContain("商业棚拍质感");
    expect((textarea as HTMLTextAreaElement).value).toContain("环境音效");

    fireEvent.click(screen.getByRole("button", { name: "撤销润色" }));
    expect(textarea).toHaveValue("玻璃气泡水特写");

    first.unmount();
    render(<VideoWorkspace api={api} enabled accountKey="user-1" onOpenSettings={vi.fn()} />);
    expect(screen.getByLabelText("视频画面描述")).toHaveValue("玻璃气泡水特写");
    expect(screen.getByRole("button", { name: "选择视频风格预设" })).toHaveTextContent("风格 · 产品广告");
  });

  it("keeps filters in one popover with an active count and a clear action", async () => {
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);

    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.change(await screen.findByLabelText("任务状态"), { target: { value: "failed" } });
    await waitFor(() => expect(api.history).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" })));
    expect(screen.getByRole("button", { name: "筛选，已启用 1 项" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(api.history).toHaveBeenLastCalledWith(expect.objectContaining({ status: undefined })));
    expect(screen.getByRole("button", { name: "筛选" })).toBeInTheDocument();
  });

  it("merges ratio, duration and resolution into one spec popover", async () => {
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);

    const spec = screen.getByRole("button", { name: "视频规格" });
    expect(spec).toHaveTextContent("16:9 · 4s · 1080p");
    expect(screen.queryByRole("group", { name: "视频时长" })).not.toBeInTheDocument();

    fireEvent.click(spec);
    expect(within(await screen.findByRole("group", { name: "视频时长" })).queryByRole("button", { name: "5s" })).toBeNull();
    fireEvent.click(within(await screen.findByRole("group", { name: "视频画幅" })).getByRole("button", { name: "9:16" }));
    fireEvent.click(within(screen.getByRole("group", { name: "视频时长" })).getByRole("button", { name: "8s" }));
    fireEvent.click(within(screen.getByRole("group", { name: "视频分辨率" })).getByRole("button", { name: "720p" }));
    expect(screen.getByRole("button", { name: "视频规格" })).toHaveTextContent("9:16 · 8s · 720p");
  });

  it("shows a progress ring on running cards and keeps retry visible on failed cards", async () => {
    const running: VideoTask = { ...makeTasks()[0], id: "task-run", prompt: "进行中的城市延时", status: "running", progress: 40, elapsedSec: 30 };
    const queued: VideoTask = { ...running, id: "task-queue", prompt: "排队中的海岸", status: "queued", progress: 0, elapsedSec: 0 };
    const failed = makeTasks()[2];
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [running, queued, failed], has_more: false, serviceReady: true }) });
    const { container } = render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText("进行中的城市延时");

    const runningCard = screen.getByText("进行中的城市延时").closest("article")!;
    expect(runningCard.querySelector(".video-progress-ring")).toBeInTheDocument();
    expect(within(runningCard).getByText("40%")).toBeInTheDocument();
    expect(within(runningCard).getByText(/预计还需/)).toBeInTheDocument();
    expect(within(runningCard).getByRole("button", { name: "关注进度" })).toBeInTheDocument();

    const queuedCard = screen.getByText("排队中的海岸").closest("article")!;
    expect(within(queuedCard).getByText("等待空闲通道")).toBeInTheDocument();

    const failedCard = screen.getByText("高空俯拍海岸礁石与翻涌海浪。").closest("article")!;
    expect(failedCard.querySelector(".video-card-actions")).toHaveAttribute("data-persist");
    expect(within(failedCard).getByRole("button", { name: "复用重试" })).toBeInTheDocument();
    expect(container.querySelector(".video-running-banner")).not.toBeInTheDocument();
  });

  it("collapses the idle composer to one line and expands on focus or draft", async () => {
    const api = makeFakeApi();
    const { container } = render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);
    const composer = container.querySelector(".video-composer")!;
    const gallery = screen.getByLabelText("视频创作历史");

    expect(composer).toHaveClass("is-collapsed");
    fireEvent.focus(screen.getByLabelText("视频画面描述"));
    expect(composer).not.toHaveClass("is-collapsed");

    fireEvent.pointerDown(gallery);
    expect(composer).toHaveClass("is-collapsed");

    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "草稿" } });
    fireEvent.pointerDown(gallery);
    expect(composer).not.toHaveClass("is-collapsed");
  });

  it("fills the composer from the inspiration popover", async () => {
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);

    fireEvent.click(screen.getByRole("button", { name: "灵感示例" }));
    fireEvent.click(await screen.findByRole("button", { name: /雨夜街景/ }));

    expect(screen.getByLabelText("视频画面描述")).toHaveValue("雨夜霓虹街道慢推镜头，潮湿路面倒映青紫霓虹灯光，细雨轻轻飘落，电影质感。");
  });

  it("lists running tasks in the tray and cancels from it", async () => {
    const running: VideoTask = { ...makeTasks()[0], id: "task-run", prompt: "进行中的城市延时", status: "running", progress: 40, elapsedSec: 30 };
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [running], has_more: false, serviceReady: true }) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findAllByText(/进行中的城市延时/);

    fireEvent.click(screen.getByRole("button", { name: "进行中的任务 1/2" }));
    const tray = await screen.findByText(/进行中的任务 · 最多同时 2 个/);
    const row = tray.parentElement!;
    expect(within(row).getByText("进行中的城市延时")).toBeInTheDocument();

    fireEvent.click(within(row).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(api.cancel).toHaveBeenCalledWith("task-run"));
  });

  it("toggles camera motions from the motion library into the prompt", async () => {
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);
    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "清晨的咖啡馆" } });

    fireEvent.click(screen.getByRole("button", { name: "选择镜头运动" }));
    const library = await screen.findByRole("group", { name: "镜头运动库" });
    expect(within(library).getAllByRole("button")).toHaveLength(8);

    fireEvent.click(within(library).getByRole("button", { name: "向左横摇" }));
    expect(screen.getByLabelText("视频画面描述")).toHaveValue("清晨的咖啡馆，向左横摇");
    expect(screen.getByRole("button", { name: "选择镜头运动" })).toHaveTextContent("镜头 · 向左横摇");

    fireEvent.click(within(library).getByRole("button", { name: "向左横摇" }));
    expect(screen.getByLabelText("视频画面描述")).toHaveValue("清晨的咖啡馆");
  });

  it("switches between videos in the review dialog without hijacking player arrow keys", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn().mockReturnValue("blob:media"), revokeObjectURL: vi.fn() }));
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: /查看 雨夜霓虹街道慢推镜头/ }));
    let dialog = screen.getByRole("dialog", { name: "视频详情" });
    expect(within(dialog).getByText("1 / 4")).toBeInTheDocument();

    await waitFor(() => expect(within(dialog).getByRole("group", { name: "视频播放舞台" })).toBeInTheDocument());
    fireEvent.keyDown(within(dialog).getByRole("group", { name: "视频播放舞台" }), { key: "ArrowRight" });
    expect(within(dialog).getByText("1 / 4")).toBeInTheDocument();

    fireEvent.keyDown(within(dialog).getByRole("button", { name: "关闭详情" }), { key: "ArrowRight" });
    dialog = screen.getByRole("dialog", { name: "视频详情" });
    expect(within(dialog).getByText("2 / 4")).toBeInTheDocument();
    expect(within(dialog).getByText("缓慢推镜，小狐狸在雨后森林里轻轻抬头。")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "上一条视频" }));
    expect(within(screen.getByRole("dialog", { name: "视频详情" })).getByText("1 / 4")).toBeInTheDocument();
  });

  it("selects real reference frame from works, crops composition, and submits generation", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn().mockReturnValue("blob:thumb"), revokeObjectURL: vi.fn() }));
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);

    fireEvent.click(screen.getByRole("tab", { name: "图生视频" }));
    fireEvent.click(screen.getByRole("button", { name: "选择首帧" }));
    fireEvent.click(await screen.findByRole("button", { name: "竖屏狐狸参考.png" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "裁剪构图" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "裁剪构图" }));
    const cropDialog = screen.getByRole("dialog", { name: "裁剪构图与安全区预检" });
    expect(within(cropDialog).getByText("85% 主体安全区")).toBeInTheDocument();
    fireEvent.click(within(cropDialog).getByRole("button", { name: "应用裁剪" }));

    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "镜头缓缓推进" } });
    const checkbox = screen.getByRole("checkbox", { name: /我同意将参考图发送到「Google Veo」/ });
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: "生成视频" }));

    await waitFor(() => expect(api.generate).toHaveBeenCalledWith(expect.objectContaining({
      mode: "image_to_video",
      profile_id: "p-veo",
      confirm_data_boundary: true,
    })));
  });

  it("handles detail playback, frame stepping, waveform, uncertain check, and batch operations", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn().mockReturnValue("blob:media"), revokeObjectURL: vi.fn() }));
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: /查看 雨夜霓虹街道慢推镜头/ }));
    const dialog = screen.getByRole("dialog", { name: "视频详情" });
    await waitFor(() => expect(dialog.querySelector("video")).toBeInTheDocument());
    const video = dialog.querySelector("video")!;
    const audioTracks = { length: 0 };
    Object.defineProperty(video, "audioTracks", { value: audioTracks });
    fireEvent.loadedMetadata(video);
    expect(within(dialog).getByText("无音轨")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "静音" })).toBeEnabled();
    audioTracks.length = 1;
    fireEvent.loadedMetadata(video);
    expect(within(dialog).getByLabelText("音频波形时间轴")).toBeInTheDocument();
    const nextFrame = within(dialog).getByRole("button", { name: "下一帧" });
    expect(nextFrame).toHaveAttribute("aria-keyshortcuts", ".");
    fireEvent.click(nextFrame);
    expect(within(dialog).getByText("00:00.0 / 00:05.0")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭详情" }));

    // 验证待确认任务核实。
    fireEvent.click(screen.getByRole("button", { name: /查看 微距水滴在叶片上颤动/ }));
    const uncertainDialog = screen.getByRole("dialog", { name: "视频详情" });
    fireEvent.click(within(uncertainDialog).getByRole("button", { name: "查询任务状态" }));
    await waitFor(() => expect(api.task).toHaveBeenCalledWith("task-4"));
    fireEvent.click(within(uncertainDialog).getByRole("button", { name: "关闭详情" }));

    // 批量管理删除失败任务。
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(await screen.findByRole("button", { name: "批量管理" }));
    const batchBar = screen.getByRole("region", { name: "批量管理操作栏" });
    fireEvent.click(within(batchBar).getByRole("button", { name: "选中失败/已取消" }));
    fireEvent.click(within(batchBar).getByRole("button", { name: "批量删除" }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith("task-3"));
  });

  it("suggests the closest supported crop for portrait and ultra-wide frames", () => {
    expect(aspectRatioFromDimensions(1584, 672, ["16:9", "21:9"])).toBe("21:9");
    expect(aspectRatioFromDimensions(832, 1104, ["3:4", "9:16"])).toBe("3:4");
    expect(aspectRatioFromDimensions(1584, 672, ["16:9", "9:16"])).toBe("16:9");
  });

  it("keeps continuous durations in sync and restricts image-only ratios", async () => {
    const model: VideoModelOption = {
      ...makeModels()[0], durations: Array.from({ length: 9 }, (_, i) => i + 2),
      aspectRatios: ["16:9", "9:16"], imageAspectRatios: ["16:9", "9:16", "21:9"],
    };
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    fireEvent.click(await screen.findByRole("tab", { name: "图生视频" }));
    fireEvent.click(await screen.findByRole("button", { name: "视频规格" }));
    fireEvent.click(await screen.findByRole("button", { name: "21:9" }));
    const range = screen.getByRole("slider", { name: "视频时长（秒）" });
    fireEvent.change(range, { target: { value: "7" } });
    expect(screen.getByRole("button", { name: "视频规格" })).toHaveTextContent("21:9 · 7s");
    fireEvent.click(screen.getByRole("button", { name: "视频规格" }));
    fireEvent.click(screen.getByRole("tab", { name: "文生视频" }));
    expect(screen.getByRole("button", { name: "视频规格" })).toHaveTextContent("16:9 · 7s");
    fireEvent.click(screen.getByRole("button", { name: "调整视频参数" }));
    const sheet = await screen.findByRole("group", { name: "移动端视频时长" });
    expect(within(sheet).getByRole("slider")).toHaveValue("7");
    fireEvent.click(within(sheet).getByRole("button", { name: "10s" }));
    expect(within(sheet).getByRole("slider")).toHaveValue("10");
  });

  it("blocks retired endpoints without losing the draft", async () => {
    const model = { ...makeModels()[0], unavailableReason: "此模型已停用，请切换模型。" };
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    expect(await screen.findByText(model.unavailableReason)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "生成视频" })).toBeDisabled();
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("uses model-specific parameters for stale drafts and retries after switching models", async () => {
    const model = inferVideoModelOption({
      id: "p-veo", connection_id: "c-ext", model_name: "veo-3.1", enabled: true, revision: 1,
      video_options: {
        source: "manual", sizeFormat: "resolution", modes: ["text_to_video"], aspectRatios: ["9:16"],
        durations: [6, 12], resolutions: ["768p", "4k"], supportsAudio: false, supportsEndFrame: false, supportsMotionLevel: true,
      },
    });
    sessionStorage.setItem("tuantuan:video-studio:draft:default", JSON.stringify({
      mode: "image_to_video", durationSec: 8, resolution: "1080p", aspectRatio: "16:9", prompt: "草稿",
    }));
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model, makeModels()[1]]) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);
    const disabledMode = screen.getByRole("tab", { name: "图生视频" });
    expect(disabledMode).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(disabledMode);
    expect(screen.getByRole("tab", { name: "文生视频" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "视频规格" })).toHaveTextContent("9:16 · 6s · 768p");
    fireEvent.click(screen.getByRole("button", { name: "视频规格" }));
    expect(await screen.findByRole("button", { name: "6s" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "9:16" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("switch", { name: "原生音频" })).toBeNull();
    const generate = screen.getByRole("button", { name: "生成视频" });
    fireEvent.change(screen.getByLabelText("视频模型"), { target: { value: "p-wan" } });
    expect(generate).toBeDisabled();
    expect(screen.queryByRole("button", { name: "6s" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "复用重试" }));
    expect(api.generate).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "视频规格" })).toHaveTextContent("9:16 · 6s · 768p");
    fireEvent.click(screen.getByRole("button", { name: "调整视频参数" }));
    const resolution = await screen.findByLabelText("移动端视频分辨率");
    expect(resolution).toHaveValue("768p");
    expect(within(resolution).getAllByRole("option").map(item => item.textContent)).toEqual(["768p", "4k"]);
    fireEvent.change(resolution, { target: { value: "4k" } });
    const durations = screen.getByRole("group", { name: "移动端视频时长" });
    fireEvent.click(within(durations).getByRole("button", { name: "12s" }));
    expect(within(durations).getByRole("button", { name: "12s" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    fireEvent.click(generate);
    await waitFor(() => expect(api.generate).toHaveBeenCalledWith(expect.objectContaining({
      profile_id: "p-veo", duration_sec: 12, resolution: "4k", aspect_ratio: "9:16", with_audio: false,
      motion_level: "normal", mode: "text_to_video", prompt: makeTasks()[2].prompt,
    })));
  });

  it("requires a first frame for an image-only model and marks unverified settings", async () => {
    const model = inferVideoModelOption({
      id: "p-veo", connection_id: "c-ext", model_name: "custom", enabled: true, revision: 1,
      video_options: {
        source: "inferred", sizeFormat: "auto", modes: ["image_to_video"], aspectRatios: ["1:1"],
        durations: [3], resolutions: ["480p"], supportsAudio: false, supportsEndFrame: false, supportsMotionLevel: false,
      },
    });
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);
    expect(screen.getByText(/参数未经验证/)).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "文生视频" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: "复用重试" }));
    expect(screen.getByRole("button", { name: "选择首帧" })).toBeInTheDocument();
    expect(screen.getByLabelText("视频画面描述")).toHaveAttribute("placeholder", "描述图片如何动起来，也可以直接粘贴截图…");
    expect(screen.getByRole("button", { name: "生成视频" })).toBeDisabled();
    expect(estimateGenerationCostUsd({ ...model, usdPerSec720p: 0.2 }, 3, "480p", false)).toBeNull();
  });

  it("lists video models by executable purpose ahead of local guesses", async () => {
    const fetchJson = vi.fn().mockResolvedValue({
      connections: [{ id: "a", name: "Gateway", enabled: true, api_key_configured: true, model_protocol: "auto" }],
      profiles: [
        { id: "alias", connection_id: "a", enabled: true, model_name: "custom", supported_purposes: ["video"] },
        { id: "blocked", connection_id: "a", enabled: true, model_name: "sora-2", supported_purposes: [] },
      ],
    });
    const models = await createVideoStudioApi("/api", "", fetchJson).listModels();
    expect(models.map(model => model.id)).toEqual(["alias"]);
  });

  it("handles 404/501 gracefully in createVideoStudioApi history()", async () => {
    const fetchJson = vi.fn().mockRejectedValue(new ApiError("Not Found", 404));
    const client = createVideoStudioApi("/api", "token", fetchJson);
    await expect(client.history()).resolves.toEqual({ items: [], has_more: false, serviceReady: false });
  });
});

describe("VideoWorkspace 等待与提示词体验", () => {
  const runningTask = (): VideoTask => ({ ...makeTasks()[0], id: "task-run", prompt: "进行中的城市延时", status: "running", progress: 40, elapsedSec: 30 });

  it("formats the card creation time relative to today", () => {
    const now = new Date(2026, 11, 20, 12, 0);
    expect(formatCreatedAt(new Date(2026, 11, 20, 9, 5).toISOString(), now)).toBe("09:05");
    expect(formatCreatedAt(new Date(2026, 11, 19, 23, 30).toISOString(), now)).toBe("昨天 23:30");
    expect(formatCreatedAt(new Date(2026, 11, 16, 18, 20).toISOString(), now)).toBe("12月16日");
  });

  it("scrolls to the top and highlights the new card after submitting", async () => {
    const api = makeFakeApi();
    const { container } = render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);
    const scroller = container.querySelector(".studio-scroll")!;
    let top = 300;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: value => { top = value; } });

    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "清晨的咖啡馆" } });
    fireEvent.click(screen.getByRole("button", { name: "生成视频" }));

    await waitFor(() => expect(container.querySelector(".video-card.is-fresh")).not.toBeNull());
    expect(top).toBe(0);
  });

  it("prefixes the tab title while tasks run and restores it on unmount", async () => {
    document.title = "团团";
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [runningTask()], has_more: false, serviceReady: true }) });
    const { unmount } = render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await waitFor(() => expect(document.title).toBe("(1) 视频生成中 · 团团"));
    unmount();
    expect(document.title).toBe("团团");
  });

  it("marks the title and notifies when a task finishes in a background tab", async () => {
    document.title = "团团";
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    const notification = vi.fn();
    vi.stubGlobal("Notification", Object.assign(notification, { permission: "granted", requestPermission: vi.fn() }));
    localStorage.setItem("tuantuan:video-studio:notify:default", "1");
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [runningTask()], has_more: false, serviceReady: true }) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findAllByText(/进行中的城市延时/);

    await waitFor(() => expect(document.title).toBe("✓ 视频已完成 · 团团"), { timeout: 5000 });
    expect(notification).toHaveBeenCalledWith("视频已完成", { body: expect.any(String) });

    Reflect.deleteProperty(document, "hidden");
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(document.title).toBe("团团"));
  }, 10000);

  it("asks for permission when enabling notifications and stays off when denied", async () => {
    const requestPermission = vi.fn().mockResolvedValue("denied");
    vi.stubGlobal("Notification", Object.assign(vi.fn(), { permission: "default", requestPermission }));
    render(<VideoWorkspace api={makeFakeApi()} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);

    fireEvent.click(screen.getByRole("button", { name: "进行中的任务 0/2" }));
    fireEvent.click(await screen.findByRole("switch", { name: "完成时通知我" }));

    await waitFor(() => expect(requestPermission).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("浏览器未允许通知，请在站点设置中开启后重试。")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "完成时通知我" })).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem("tuantuan:video-studio:notify:default")).toBeNull();
  });

  it("shows the earliest start time on queued cards from running estimates", async () => {
    const queued: VideoTask = { ...runningTask(), id: "task-queued", prompt: "排队中的海边日出", status: "queued", progress: 0, elapsedSec: 0 };
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [queued, runningTask()], has_more: false, serviceReady: true }) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    expect(await screen.findByText(/最早.*后开始/)).toBeInTheDocument();
  });

  it("composes prompt terms from groups and toggles them off", async () => {
    render(<VideoWorkspace api={makeFakeApi()} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);
    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "清晨的咖啡馆" } });

    fireEvent.click(screen.getByRole("button", { name: "选择描述词" }));
    const lighting = await screen.findByRole("group", { name: "光线" });
    fireEvent.click(within(lighting).getByRole("button", { name: "逆光" }));
    fireEvent.click(within(screen.getByRole("group", { name: "景别" })).getByRole("button", { name: "特写" }));

    expect(screen.getByLabelText("视频画面描述")).toHaveValue("清晨的咖啡馆，逆光，特写");
    expect(screen.getByRole("button", { name: "选择描述词" })).toHaveTextContent("描述词 · 2");

    fireEvent.click(within(lighting).getByRole("button", { name: "逆光" }));
    expect(screen.getByLabelText("视频画面描述")).toHaveValue("清晨的咖啡馆，特写");
  });

  it("saves favourite prompts per account and reuses or removes them from the inspiration popover", async () => {
    render(<VideoWorkspace api={makeFakeApi()} enabled accountKey="u1" onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);
    expect(screen.getByRole("button", { name: "收藏当前描述" })).toBeDisabled();

    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "清晨的咖啡馆" } });
    fireEvent.click(screen.getByRole("button", { name: "收藏当前描述" }));
    expect(JSON.parse(localStorage.getItem("tuantuan:video-studio:saved-prompts:u1")!)).toEqual(["清晨的咖啡馆"]);
    expect(screen.getByRole("button", { name: "收藏当前描述" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "灵感示例" }));
    fireEvent.click(await screen.findByRole("button", { name: "清晨的咖啡馆" }));
    expect(screen.getByLabelText("视频画面描述")).toHaveValue("清晨的咖啡馆");
  });

  it("removes a saved prompt from the inspiration popover", async () => {
    localStorage.setItem("tuantuan:video-studio:saved-prompts:u1", JSON.stringify(["清晨的咖啡馆", "黄昏的海边"]));
    render(<VideoWorkspace api={makeFakeApi()} enabled accountKey="u1" onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);

    fireEvent.click(screen.getByRole("button", { name: "灵感示例" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除常用提示词 清晨的咖啡馆" }));

    expect(JSON.parse(localStorage.getItem("tuantuan:video-studio:saved-prompts:u1")!)).toEqual(["黄昏的海边"]);
  });

  it("maps provider errors to a next-step hint", () => {
    expect(failureHint("服务商返回：内容审核未通过")).toBe("调整描述后重试");
    expect(failureHint("Quota exceeded")).toBe("检查服务商额度后重试");
    expect(failureHint("request timeout")).toBe("服务繁忙，稍后用原参数重试");
    expect(failureHint("未知错误")).toBeNull();
    expect(failureHint(undefined)).toBeNull();
  });

  it("shows the hint and first frame backdrop on failed cards", async () => {
    const failed: VideoTask = {
      ...makeTasks()[2],
      error: "服务商返回：内容审核未通过",
      firstFrame: { id: "ref-1", label: "首帧", url: "data:image/png;base64,AAAA", width: 16, height: 9, source: "upload" },
    };
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [failed], has_more: false, serviceReady: true }) });
    const { container } = render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    expect(await screen.findByText("调整描述后重试")).toBeInTheDocument();
    expect(container.querySelector(".video-card-placeholder.has-frame")).not.toBeNull();
  });

  it("shows estimated time on every spec option and explains the model in an info popover", async () => {
    render(<VideoWorkspace api={makeFakeApi()} enabled onOpenSettings={vi.fn()} />);
    await screen.findByText(/雨夜霓虹街道慢推镜头/);

    fireEvent.click(screen.getByRole("button", { name: "视频规格" }));
    const durations = await screen.findByRole("group", { name: "视频时长" });
    within(durations).getAllByRole("button").forEach(button => expect(button).toHaveTextContent(/约 .+(分钟|秒)/));
    expect(within(durations).getByRole("button", { name: "8s" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    fireEvent.click(screen.getByRole("button", { name: "模型能力说明" }));
    expect(await screen.findByText(/请核对模型配置/)).toBeInTheDocument();
  });

  it("sends notices to the global toast and lets the user undo a favourite", async () => {
    const manager = Toast.createToastManager<object>();
    const add = vi.spyOn(manager, "add");
    render(
      <Feedback.Provider value={manager}>
        <VideoWorkspace api={makeFakeApi()} enabled accountKey="u2" onOpenSettings={vi.fn()} />
      </Feedback.Provider>,
    );
    await screen.findByText(/雨夜霓虹街道慢推镜头/);

    fireEvent.change(screen.getByLabelText("视频画面描述"), { target: { value: "清晨的咖啡馆" } });
    fireEvent.click(screen.getByRole("button", { name: "收藏当前描述" }));
    const toast = add.mock.calls.at(-1)![0];
    expect(toast.actionProps?.children).toBe("撤销");
    expect(JSON.parse(localStorage.getItem("tuantuan:video-studio:saved-prompts:u2")!)).toEqual(["清晨的咖啡馆"]);

    act(() => { toast.actionProps?.onClick?.(undefined as never); });
    expect(JSON.parse(localStorage.getItem("tuantuan:video-studio:saved-prompts:u2")!)).toEqual([]);
    expect(screen.queryByText(/已收藏该描述/)).toBeNull();
  });
});
