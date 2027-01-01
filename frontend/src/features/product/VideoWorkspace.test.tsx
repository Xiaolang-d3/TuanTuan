import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Toast } from "@base-ui/react/toast";
import { ApiError } from "../../api/client";
import { Feedback } from "../../components/ui/Feedback";
import { aspectRatioFromDimensions, createVideoStudioApi, failureHint, formatCreatedAt, inferVideoModelOption, type VideoModelOption, type VideoReferenceCandidate, type VideoStudioApi, type VideoTask } from "./videoStudioApi";
import { VideoWorkspace } from "./VideoWorkspace";

const SAMPLE_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function samplePngBlob(): Blob {
  const raw = atob(SAMPLE_PNG_BASE64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: "image/png" });
}

// 审片页标题会显示当前视频名称，卡片相关断言只在生成记录列表内查找。
async function historyList() {
  return within(await screen.findByLabelText("视频创作历史"));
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
    updateWork: vi.fn().mockResolvedValue({}),
    videoFile: vi.fn().mockResolvedValue(new Blob(["mp4"], { type: "video/mp4" })),
    videoStream: { path: (id: string) => `/video-studio/tasks/${id}/file`, load: vi.fn().mockResolvedValue(new Blob(["mp4"], { type: "video/mp4" })), apiBase: "", accessToken: "" },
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
  it("shares the canvas and selected clip with cinema mode and keeps the draft across the create switch", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:film", revokeObjectURL: vi.fn() }));
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    sessionStorage.setItem("tuantuan:video-studio:draft:default", JSON.stringify({ prompt: "保留这段描述" }));
    const { container } = render(<VideoWorkspace api={makeFakeApi()} enabled onOpenSettings={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "切换到第 2 条" }));
    expect(screen.queryByRole("textbox", { name: "画面描述" })).toBeNull();
    await waitFor(() => expect(container.querySelector(".vu-canvas video")).toBeInTheDocument());
    const film = container.querySelector(".vu-canvas video")!;
    fireEvent.click(screen.getByRole("button", { name: "影院模式" }));
    expect(screen.getByRole("button", { name: "影院模式" })).toHaveAttribute("aria-pressed", "true");
    expect(container.querySelector(".vu-canvas video")).toBe(film);
    fireEvent.click(screen.getByRole("button", { name: "影院模式" }));
    expect(screen.getByRole("button", { name: "切换到第 2 条" })).toHaveAttribute("aria-current", "true");
    fireEvent.click(within(screen.getByRole("group", { name: "视频工作区" })).getByRole("button", { name: "创作" }));
    expect(await screen.findByRole("textbox", { name: "画面描述" })).toHaveValue("保留这段描述");
    const workspace = screen.getByRole("region", { name: "视频创作工作台" });
    expect(workspace.scrollTop).toBe(0);
    fireEvent.scroll(workspace, { target: { scrollTop: 120 } });
    fireEvent.click(within(screen.getByRole("group", { name: "视频工作区" })).getByRole("button", { name: "审片" }));
    expect(await screen.findByRole("button", { name: "切换到第 2 条" })).toHaveAttribute("aria-current", "true");
    expect(workspace.scrollTop).toBe(0);
    expect(screen.getByRole("heading", { name: /缓慢推镜/ })).toBeVisible();
    fireEvent.scroll(workspace, { target: { scrollTop: 65 } });
    fireEvent.click(screen.getByRole("button", { name: "创作" }));
    expect(workspace.scrollTop).toBe(120);
    fireEvent.click(screen.getByRole("button", { name: "审片" }));
    expect(workspace.scrollTop).toBe(65);
  });

  it("compares only completed clips and shows the chosen one on the canvas without generating", async () => {
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "对比" }));
    const compare = within(await screen.findByRole("dialog", { name: "视频对比" }));
    expect(within(compare.getByLabelText("B 片段")).getAllByRole("option")).toHaveLength(2);
    // 默认左右同步对比，其余布局收在下拉里，不再平铺成按钮。
    const layout = compare.getByLabelText("对比布局");
    expect(layout).toHaveValue("左右");
    expect(compare.queryByRole("button", { name: "四宫格" })).toBeNull();
    fireEvent.change(layout, { target: { value: "滑动" } });
    fireEvent.change(compare.getByLabelText("滑动分界"), { target: { value: "25" } });
    expect(compare.getByLabelText("滑动分界")).toHaveValue("25");
    fireEvent.click(compare.getByRole("button", { name: "参数差异" }));
    expect(compare.getByRole("table")).toHaveTextContent("画面描述");
    fireEvent.change(layout, { target: { value: "左右" } });
    fireEvent.click(compare.getByRole("button", { name: /缓慢推镜/ }));
    expect(compare.queryByRole("button", { name: /主版本|采用/ })).toBeNull();
    fireEvent.click(compare.getByRole("button", { name: "在画布查看" }));
    expect(screen.getByRole("button", { name: "切换到第 2 条" })).toHaveAttribute("aria-current", "true");
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("keeps zoom, composition guides and canvas background in the canvas popover", async () => {
    const { container } = render(<VideoWorkspace api={makeFakeApi()} enabled onOpenSettings={vi.fn()} />);
    await screen.findByRole("button", { name: "对比" });
    const actions = within(screen.getByRole("group", { name: "视频操作" }));
    expect(actions.getByRole("button", { name: "精准截帧" }).closest(".vu-canvas")).toBeNull();
    expect(actions.getByRole("button", { name: "使用片尾续拍" })).toBeEnabled();
    expect(screen.queryByLabelText("构图辅助")).toBeNull();
    expect(screen.queryByLabelText("画布背景")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "画布" }));
    fireEvent.click(within(await screen.findByRole("group", { name: "构图辅助" })).getByRole("button", { name: "九宫格" }));
    expect(container.querySelector('.vu-guide[data-guide="九宫格"]')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("group", { name: "缩放" })).getByRole("button", { name: "2×" }));
    expect(within(screen.getByRole("group", { name: "缩放" })).getByRole("button", { name: "2×" })).toHaveAttribute("aria-pressed", "true");
    expect((container.querySelector(".vu-canvas") as HTMLElement).style.getPropertyValue("--zoom")).toBe("2");
  });

  it("keeps a single real clip in the comparison empty state", async () => {
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [makeTasks()[0]], serviceReady: true, has_more: false }) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "对比" }));
    expect(await screen.findByText(/只有一条可播放的视频/)).toBeInTheDocument();
    expect(screen.queryByLabelText("B 片段")).toBeNull();
  });

  it("treats continuations as an ordered shot sequence instead of alternative versions", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:film", revokeObjectURL: vi.fn() }));
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const [city, fox] = makeTasks();
    const other = { ...city, id: "other", prompt: "无关的城市夜景", aspectRatio: "9:16" as const };
    const first = { ...fox, id: "shot-1", prompt: "第一镜，小狐狸抬头", aspectRatio: "16:9" as const, createdAt: "2026-12-16T17:00:00+08:00" };
    const second = { ...fox, id: "shot-2", prompt: "第二镜，小狐狸奔跑", aspectRatio: "16:9" as const, createdAt: "2026-12-16T17:30:00+08:00", parentTaskId: "shot-1" };
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [other, second, first], has_more: false, serviceReady: true }) });
    const { container } = render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await screen.findByRole("button", { name: "切换到第 1 条" });
    expect(screen.queryByRole("button", { name: "镜头序列" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "切换到第 2 条" }));
    expect(screen.getByRole("button", { name: "镜头序列" })).toHaveTextContent("镜头 2/2");
    fireEvent.click(screen.getByRole("button", { name: "对比" }));
    // 默认对比同画幅的另一条，而不是列表里紧邻的竖屏视频。
    expect(within(await screen.findByRole("dialog", { name: "视频对比" })).getByLabelText("B 片段")).toHaveValue("shot-1");
    fireEvent.click(screen.getByRole("button", { name: "关闭审片" }));
    fireEvent.click(screen.getByRole("button", { name: "镜头序列" }));
    const sequence = within(await screen.findByRole("dialog", { name: "镜头序列" }));
    expect(sequence.getAllByRole("button", { name: /^镜头 \d/ }).map(item => item.textContent)).toEqual([
      expect.stringContaining("镜头 1"), expect.stringContaining("镜头 2 · veo-3.1 · 当前"),
    ]);
    expect(sequence.queryByRole("button", { name: /主版本/ })).toBeNull();
    fireEvent.click(sequence.getByRole("button", { name: "关闭审片" }));

    fireEvent.click(screen.getByRole("button", { name: "影院模式" }));
    expect(screen.getAllByRole("button", { name: /^切换到镜头/ }).map(item => item.getAttribute("title"))).toEqual([first.prompt, second.prompt]);
    expect(screen.queryByRole("button", { name: /^入 / })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "切换到镜头 1" }));
    fireEvent.click(screen.getByRole("button", { name: "连续播放" }));
    await waitFor(() => expect(container.querySelector(".vu-canvas video")).toBeInTheDocument());
    fireEvent.ended(container.querySelector(".vu-canvas video")!);
    expect(screen.getByRole("button", { name: "切换到镜头 2" })).toHaveAttribute("aria-current", "true");
    await waitFor(() => expect(container.querySelector(".vu-canvas video")).toBeInTheDocument());
    fireEvent.ended(container.querySelector(".vu-canvas video")!);
    expect(screen.getByRole("button", { name: "切换到镜头 2" })).toHaveAttribute("aria-current", "true");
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
    expect(within(dialog).getByText("有声")).toBeInTheDocument();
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
    expect(screen.queryByRole("button", { name: "生成视频" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "配置视频模型" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("loads history, filters via API, switches gallery layout, and adapts model controls", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn().mockReturnValue("blob:thumb"), revokeObjectURL: vi.fn() }));
    const api = makeFakeApi();
    const { container } = render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);

    expect(await (await historyList()).findByText(/雨夜霓虹街道慢推镜头/)).toBeInTheDocument();
    expect(container.querySelector(".video-card-backdrop")).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole("group", { name: "画廊视图" })).getByRole("button", { name: "原比例" }));
    expect(container.querySelector('.video-card-cover[data-aspect="9:16"]')).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.click(within(await screen.findByRole("group", { name: "创作模式" })).getByRole("button", { name: "图生视频" }));
    expect(screen.getByRole("button", { name: "筛选，已启用 1 项" })).toBeInTheDocument();
    await waitFor(() => expect(api.history).toHaveBeenCalledWith(expect.objectContaining({ mode: "image_to_video" })));
    expect((await historyList()).queryByText(/雨夜霓虹街道慢推镜头/)).not.toBeInTheDocument();
  });

  it("keeps filters in one popover with an active count and a clear action", async () => {
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await (await historyList()).findByText(/雨夜霓虹街道慢推镜头/);

    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.change(await screen.findByLabelText("任务状态"), { target: { value: "failed" } });
    await waitFor(() => expect(api.history).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" })));
    expect(screen.getByRole("button", { name: "筛选，已启用 1 项" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(api.history).toHaveBeenLastCalledWith(expect.objectContaining({ status: undefined })));
    expect(screen.getByRole("button", { name: "筛选" })).toBeInTheDocument();
  });

  it("shows a progress ring on running cards and keeps retry visible on failed cards", async () => {
    const running: VideoTask = { ...makeTasks()[0], id: "task-run", prompt: "进行中的城市延时", status: "running", progress: 40, elapsedSec: 30 };
    const queued: VideoTask = { ...running, id: "task-queue", prompt: "排队中的海岸", status: "queued", progress: 0, elapsedSec: 0 };
    const failed = makeTasks()[2];
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [running, queued, failed], has_more: false, serviceReady: true }) });
    const { container } = render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    const list = await historyList();
    const runningCard = (await list.findByText("进行中的城市延时")).closest("article")!;
    expect(runningCard.querySelector(".video-progress-ring")).toBeInTheDocument();
    expect(within(runningCard).getByText("40%")).toBeInTheDocument();
    expect(within(runningCard).getByText("已耗时 00:30")).toBeInTheDocument();
    expect(within(runningCard).queryByText(/预计|即将完成/)).toBeNull();
    expect(within(runningCard).getByRole("button", { name: "关注进度" })).toBeInTheDocument();

    const queuedCard = list.getByText("排队中的海岸").closest("article")!;
    expect(within(queuedCard).getByText("等待空闲通道")).toBeInTheDocument();

    const failedCard = list.getByText("高空俯拍海岸礁石与翻涌海浪。").closest("article")!;
    expect(failedCard.querySelector(".video-card-actions")).toHaveAttribute("data-persist");
    expect(within(failedCard).getByRole("button", { name: "复用参数" })).toBeInTheDocument();
    expect(container.querySelector(".video-running-banner")).not.toBeInTheDocument();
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

    fireEvent.click(within(row).getByRole("button", { name: "停止跟踪" }));
    expect(api.cancel).not.toHaveBeenCalled();
    expect(await screen.findByText(/服务商可能继续生成并计费/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    await waitFor(() => expect(api.cancel).toHaveBeenCalledWith("task-run"));
    expect(await screen.findByText(/服务商可能仍会继续生成并计费，不保证退款/)).toBeInTheDocument();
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
    expect(within(dialog).getByText("无声")).toBeInTheDocument();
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
    // 删除服务器上的记录和文件前必须确认。
    const confirm = await screen.findByRole("dialog", { name: /删除选中的 1 条视频记录/ });
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(within(batchBar).getByRole("button", { name: "批量删除" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: /删除选中的 1 条视频记录/ })).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith("task-3"));
  });

  it("detail delete asks for confirmation inside the dialog before removing the record", async () => {
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /查看 高空俯拍海岸礁石/ }));
    const dialog = within(screen.getByRole("dialog", { name: "视频详情" }));
    fireEvent.click(dialog.getByRole("button", { name: "删除记录" }));
    const confirm = within(dialog.getByRole("group", { name: "确认删除" }));
    expect(confirm.getByText(/无法恢复/)).toBeVisible();
    fireEvent.click(confirm.getByRole("button", { name: "取消" }));
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "删除记录" }));
    fireEvent.click(within(dialog.getByRole("group", { name: "确认删除" })).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith("task-3"));
    expect(screen.queryByRole("dialog", { name: "视频详情" })).toBeNull();
  });

  it("stars clips on the review canvas through the shared work state", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:film", revokeObjectURL: vi.fn() }));
    const api = makeFakeApi();
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    const star = await screen.findByRole("button", { name: "收藏" });
    fireEvent.click(star);
    await waitFor(() => expect(api.updateWork).toHaveBeenCalledWith("task-1", { starred: true }));
    expect(await screen.findByRole("button", { name: "取消收藏" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "已收藏" }));
    expect(screen.getAllByRole("button", { name: /^切换到第/ })).toHaveLength(1);
    expect(localStorage.getItem("tuantuan:video-studio:draft:default:stars")).toBeNull();
  });

  it("migrates browser-only names and stars to the server once and keeps failed ones for retry", async () => {
    localStorage.setItem("tuantuan.video.a15.works.u9", JSON.stringify({ works: {
      "task-1": { name: "雨夜", star: true }, "task-2": { name: "狐狸", hidden: true }, gone: { star: true },
    } }));
    localStorage.setItem("tuantuan:video-studio:draft:u9:stars", "task-3|task-1");
    localStorage.setItem("tuantuan:video-studio:draft:u9:main", "task-2");
    const api = makeFakeApi({
      updateWork: vi.fn().mockImplementation(async (id: string) => {
        if (id === "gone") throw new ApiError("作品不存在", 404);
        if (id === "task-3") throw new TypeError("网络断开");
        return {};
      }),
    });
    const pendingKey = "tuantuan:video-studio:draft:u9:work-migration";
    const first = render(<VideoWorkspace api={api} enabled accountKey="u9" onOpenSettings={vi.fn()} />);
    await waitFor(() => expect(api.updateWork).toHaveBeenCalledTimes(4));
    expect(api.updateWork).toHaveBeenCalledWith("task-1", { title: "雨夜", starred: true });
    expect(api.updateWork).toHaveBeenCalledWith("task-2", { title: "狐狸" });
    // 本机作品记录立即只留隐藏标记，失败的一项单独留待重试。
    expect(JSON.parse(localStorage.getItem("tuantuan.video.a15.works.u9")!).works).toEqual({ "task-2": { hidden: true } });
    await waitFor(() => expect(JSON.parse(localStorage.getItem(pendingKey)!)).toEqual({ "task-3": { starred: true } }));
    expect(localStorage.getItem("tuantuan:video-studio:draft:u9:stars")).toBeNull();
    expect(localStorage.getItem("tuantuan:video-studio:draft:u9:main")).toBeNull();

    first.unmount();
    vi.mocked(api.updateWork).mockClear().mockResolvedValue({});
    render(<VideoWorkspace api={api} enabled accountKey="u9" onOpenSettings={vi.fn()} />);
    await waitFor(() => expect(localStorage.getItem(pendingKey)).toBeNull());
    expect(api.updateWork).toHaveBeenCalledTimes(1);
    expect(api.updateWork).toHaveBeenCalledWith("task-3", { starred: true });
  });

  it("suggests the closest supported crop for portrait and ultra-wide frames", () => {
    expect(aspectRatioFromDimensions(1584, 672, ["16:9", "21:9"])).toBe("21:9");
    expect(aspectRatioFromDimensions(832, 1104, ["3:4", "9:16"])).toBe("3:4");
    expect(aspectRatioFromDimensions(1584, 672, ["16:9", "9:16"])).toBe("16:9");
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

describe("VideoWorkspace 创作视图", () => {
  const key = "tuantuan:video-studio:draft:default";
  const generate = () => screen.getByRole("button", { name: /^(生成视频|再次生成)/ });

  async function openCreate(api = makeFakeApi()) {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:thumb", revokeObjectURL: vi.fn() }));
    const view = await act(async () => render(<VideoWorkspace initialView="create" api={api} enabled onOpenSettings={vi.fn()} />));
    return { ...view, input: screen.getByRole<HTMLTextAreaElement>("textbox", { name: "画面描述" }) };
  }

  const gateway = () => inferVideoModelOption({
    id: "p-veo", connection_id: "gateway", model_name: "kling-4.0-time", enabled: true, revision: 1,
    video_options: {
      ...makeModels()[0], publicMediaUpload: true, fixedParameters: true, followsFirstFrame: true,
      supportsAudio: false, nativeAudio: true, supportsMotionLevel: false, supportsEndFrame: true,
      durations: Array.from({ length: 28 }, (_, index) => index + 3),
    },
  });

  const seedance = (): VideoModelOption => ({
    ...gateway(), name: "hseedance-2.0-lite-time", requiresFastAITokenGateway: true, supportsOmni: true,
    resolutions: ["768p", "480p", "1080p", "2k", "4k"], durations: Array.from({ length: 12 }, (_, i) => 4 + i),
    aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
  });

  it("混合参考与首尾帧互斥，逐次授权后只提交已选素材且草稿不含原文件", async () => {
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([seedance()]) });
    const { input } = await openCreate(api);
    fireEvent.change(input, { target: { value: "湖面" } });
    fireEvent.click(screen.getByRole("button", { name: "图生视频" }));
    fireEvent.click(screen.getByRole("button", { name: "混合参考" }));
    expect(screen.queryByRole("button", { name: "选择首帧" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /画幅 16:9/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /21:9/ }));
    const picker = screen.getByLabelText("上传混合参考素材");
    const image = new File([samplePngBlob()], "lake.png", { type: "image/png" });
    const sound = new File(["mp3"], "wave.mp3", { type: "audio/mpeg" });
    fireEvent.change(picker, { target: { files: [sound] } });
    expect(generate()).toBeDisabled();
    fireEvent.change(picker, { target: { files: [image] } });
    const consent = screen.getByRole("checkbox", { name: /video\.fastaitoken\.com.*公网可访问/ });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(api.generate).not.toHaveBeenCalled();
    fireEvent.click(consent);
    fireEvent.click(screen.getByRole("button", { name: /移除.*wave.mp3/ }));
    expect(consent).not.toBeChecked();
    fireEvent.change(picker, { target: { files: [sound] } });
    fireEvent.click(consent);
    fireEvent.click(generate());
    await waitFor(() => expect(api.generate).toHaveBeenCalledTimes(1));
    const request = vi.mocked(api.generate).mock.calls[0][0];
    expect(request).toMatchObject({ mode: "image_to_video", resolution: "768p", aspect_ratio: "21:9",
      confirm_fastaitoken_gateway: true, confirm_data_boundary: true,
      omni_media: [`data:image/png;base64,${SAMPLE_PNG_BASE64}`, "data:audio/mpeg;base64,bXAz"] });
    expect(request.first_frame ?? request.last_frame ?? request.reference_video).toBeUndefined();
    expect(consent).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /公网可访问/ })).not.toHaveAccessibleName(/API Key/);
    expect(screen.getByRole("button", { name: "再生成一版" })).toBeDisabled();
    expect(screen.getByText(/刷新后需重选.*图片.*音频/)).toBeVisible();
    expect(sessionStorage.getItem(key)).not.toMatch(/data:|lake.png|wave.mp3/);
    fireEvent.click(screen.getByRole("button", { name: "文生视频" }));
    fireEvent.click(screen.getByRole("button", { name: "图生视频" }));
    expect(screen.getByRole("button", { name: "选择首帧" })).toBeInTheDocument();
    expect(generate()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "混合参考" }));
    expect(screen.getByRole("button", { name: /移除.*wave.mp3/ })).toBeVisible();
    expect(screen.getByRole("checkbox", { name: /公网可访问/ })).not.toBeChecked();
  });

  it("H-Seedance 恢复草稿保留有效分辨率，另建视频恢复默认值", async () => {
    sessionStorage.setItem(key, JSON.stringify({ modelId: seedance().id, resolution: "1080p" }));
    await openCreate(makeFakeApi({ listModels: vi.fn().mockResolvedValue([seedance()]) }));
    expect(JSON.parse(sessionStorage.getItem(key)!).resolution).toBe("1080p");
    fireEvent.click(screen.getByRole("button", { name: "新建视频" }));
    expect(JSON.parse(sessionStorage.getItem(key)!).resolution).toBe("768p");
  });

  it("原档案已删除时优先同服务同名模型，提示规格变化", async () => {
    const task = { ...makeTasks()[0], modelId: "old", serviceName: "原服务", durationSec: 99 };
    const model = makeModels()[0];
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model, { ...model, id: "same", serviceName: "原服务" }]),
      history: vi.fn().mockResolvedValue({ items: [task], has_more: false, serviceReady: true }) });
    await openCreate(api);
    fireEvent.click(screen.getByRole("button", { name: "生成记录" }));
    const drawer = within(await screen.findByRole("dialog", { name: "生成记录" }));
    fireEvent.click(await drawer.findByRole("button", { name: "复用参数 第 1 条" }));
    expect(await screen.findByText(/原服务.*99s →/)).toBeVisible();
    expect(JSON.parse(sessionStorage.getItem(key)!).modelId).toBe("same");
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("历史展示混合参考数量，复用时要求重新选材", async () => {
    const task: VideoTask = { ...makeTasks()[0], mode: "image_to_video", modelId: seedance().id,
      modelName: seedance().name, omniMedia: { images: 1, videos: 2, audio: 3 } };
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([seedance()]),
      history: vi.fn().mockResolvedValue({ items: [task], has_more: false, serviceReady: true }) });
    await openCreate(api);
    fireEvent.click(screen.getByRole("button", { name: "生成记录" }));
    const drawer = within(await screen.findByRole("dialog", { name: "生成记录" }));
    expect(drawer.getByText(/混合参考 · 1 张图片、2 段视频、3 段音频/)).toBeVisible();
    fireEvent.click(drawer.getByRole("button", { name: "复用参数 第 1 条" }));
    expect(await screen.findByRole("button", { name: "混合参考", pressed: true })).toBeInTheDocument();
    expect(screen.getByText(/请重新选择混合参考素材/)).toBeVisible();
    expect(generate()).toBeDisabled();
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("混合参考校验格式、各类素材数量、单文件和总大小", async () => {
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([seedance()]) });
    await openCreate(api);
    fireEvent.click(screen.getByRole("button", { name: "图生视频" }));
    fireEvent.click(screen.getByRole("button", { name: "混合参考" }));
    const picker = screen.getByLabelText("上传混合参考素材");
    fireEvent.change(picker, { target: { files: [new File(["x"], "x.gif", { type: "image/gif" })] } });
    expect(screen.getByText(/不支持.*x.gif/)).toBeInTheDocument();
    const image = new File([samplePngBlob()], "lake.png", { type: "image/png" });
    fireEvent.change(picker, { target: { files: Array(10).fill(image) } });
    expect(screen.getByText(/图片不能超过 9 张/)).toBeInTheDocument();
    expect(screen.queryByText(/lake.png/)).toBeNull();
    const audio = new File(["audio"], "water.wav", { type: "audio/wav" });
    const video = new File(["video"], "sky.mp4", { type: "video/mp4" });
    fireEvent.change(picker, { target: { files: Array(4).fill(audio) } });
    expect(screen.getByText(/音频不能超过 3 段/)).toBeInTheDocument();
    fireEvent.change(picker, { target: { files: Array(4).fill(video) } });
    expect(screen.getByText(/视频不能超过 3 段/)).toBeInTheDocument();
    Object.defineProperty(audio, "size", { value: 10 * 1024 * 1024 + 1 });
    fireEvent.change(picker, { target: { files: [audio] } });
    expect(screen.getByText(/单段音频不能超过 10 MiB/)).toBeInTheDocument();
    Object.defineProperty(video, "size", { value: 30 * 1024 * 1024 });
    fireEvent.change(picker, { target: { files: [video, image] } });
    expect(screen.getByText(/合计不能超过 30 MiB/)).toBeInTheDocument();
  });

  it("未确认的 Veo 显示服务停用原因并阻止快捷提交", async () => {
    const model = { ...gateway(), name: "veo3.1-time", unavailableReason: "视频网关未确认支持 veo3.1-time" };
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) });
    const { input } = await openCreate(api);
    fireEvent.change(input, { target: { value: "湖面" } });
    expect(screen.getByText(model.unavailableReason)).toBeVisible();
    expect(generate()).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("网关授权随连接记住，重新打开可直接生成，切换连接需重新授权", async () => {
    const model = { ...gateway(), requiresFastAITokenGateway: true };
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) });
    const { input, unmount } = await openCreate(api);
    fireEvent.change(input, { target: { value: "湖面" } });
    const consent = screen.getByRole("checkbox", { name: /video\.fastaitoken\.com/ });
    expect(consent).toBeVisible();
    expect(generate()).toBeDisabled();
    fireEvent.click(consent);
    await act(async () => fireEvent.click(generate()));
    expect(vi.mocked(api.generate).mock.calls[0][0].confirm_fastaitoken_gateway).toBe(true);
    expect(consent).not.toBeInTheDocument();
    unmount();
    const reopened = await openCreate(api);
    expect(screen.queryByRole("checkbox", { name: /fastaitoken/ })).toBeNull();
    fireEvent.change(reopened.input, { target: { value: "山间" } });
    await act(async () => fireEvent.click(generate()));
    expect(vi.mocked(api.generate).mock.calls[1][0].confirm_fastaitoken_gateway).toBe(true);
    reopened.unmount();
    const other = await act(async () => render(<VideoWorkspace initialView="create" api={api} enabled accountKey="other" onOpenSettings={vi.fn()} />));
    expect(screen.getByRole("checkbox", { name: /fastaitoken/ })).not.toBeChecked();
    other.unmount();
    await openCreate(makeFakeApi({ listModels: vi.fn().mockResolvedValue([{ ...model, gatewayConnection: "another" }]) }));
    expect(screen.getByRole("checkbox", { name: /fastaitoken/ })).not.toBeChecked();
  });

  it("公网素材上传须明确确认，交换首尾帧和再次提交时重新确认", async () => {
    const { firstFrame, lastFrame } = makeTasks()[1];
    sessionStorage.setItem(key, JSON.stringify({ mode: "image_to_video", firstFrame, lastFrame, prompt: "落日", seed: "42" }));
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([gateway()]) });
    const { input } = await openCreate(api);
    const consent = screen.getByRole("checkbox", { name: /公网可访问/ });
    expect(screen.getByRole("button", { name: "跟随首帧" })).toBeDisabled();
    expect(generate()).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(api.generate).not.toHaveBeenCalled();
    fireEvent.click(consent);
    expect(generate()).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "交换首尾帧" }));
    expect(consent).not.toBeChecked();
    fireEvent.click(consent);
    await act(async () => fireEvent.click(generate()));
    expect(api.generate).toHaveBeenCalledTimes(1);
    const request = vi.mocked(api.generate).mock.calls[0][0];
    expect(request).toMatchObject({ confirm_data_boundary: true, with_audio: false,
      first_frame: { label: lastFrame?.label }, last_frame: { label: firstFrame?.label } });
    expect(request.seed).toBeUndefined();
    expect(consent).not.toBeChecked();
    expect(screen.getByRole("button", { name: "再生成一版" })).toBeDisabled();
  });

  it("切换到不支持尾帧的模型先确认，取消保留原素材", async () => {
    const { firstFrame, lastFrame } = makeTasks()[1];
    const model = makeModels()[0];
    sessionStorage.setItem(key, JSON.stringify({ mode: "image_to_video", firstFrame, lastFrame, modelId: model.id }));
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model, { ...model, id: "single", name: "单帧模型", supportsEndFrame: false }]) });
    await openCreate(api);
    async function switchModel() {
      fireEvent.click(screen.getByRole("button", { name: `视频模型 ${model.name}` }));
      fireEvent.click(await screen.findByRole("option", { name: /单帧模型/ }));
      return within(await screen.findByRole("dialog", { name: /不提交尾帧/ }));
    }
    fireEvent.click((await switchModel()).getByRole("button", { name: "取消" }));
    expect(screen.getByRole("button", { name: "预览尾帧" })).toBeVisible();
    fireEvent.click((await switchModel()).getByRole("button", { name: "切换模型" }));
    expect(screen.queryByRole("button", { name: "预览尾帧" })).toBeNull();
    expect(screen.getByRole("button", { name: "预览首帧" })).toBeVisible();
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("模型限制尾帧分辨率时提示切换分辨率，禁止提交不兼容的请求", async () => {
    const { firstFrame, lastFrame } = makeTasks()[1];
    sessionStorage.setItem(key, JSON.stringify({ mode: "image_to_video", firstFrame, lastFrame, prompt: "落日", resolution: "720p" }));
    const model = { ...gateway(), name: "kling-2.5", endFrameResolution: "1080p" };
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) });
    const { input } = await openCreate(api);
    fireEvent.click(screen.getByRole("checkbox", { name: /公网可访问/ }));
    expect(generate()).toBeDisabled();
    expect(screen.getByText(/尾帧.*切换到 1080p/)).toHaveClass("warning");
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(api.generate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /更多设置/ }));
    fireEvent.click(await screen.findByRole("button", { name: "分辨率 720p" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "1080p" }));
    expect(generate()).toBeEnabled();
  });

  it("网关时长可选到 30 秒，显示自带声音并隐藏随机种子", async () => {
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([gateway()]) });
    await openCreate(api);
    fireEvent.click(screen.getByRole("button", { name: /视频模型 kling/ }));
    const option = await screen.findByRole("option", { name: /kling/ });
    expect(option).toHaveTextContent("3–30s · 自带声音");
    fireEvent.click(option);
    fireEvent.click(screen.getByRole("button", { name: /时长/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "30 秒" }));
    expect(screen.getByRole("button", { name: "时长 30 秒" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /更多设置/ }));
    expect(await screen.findByRole("button", { name: "声音 自带声音" })).toBeDisabled();
    expect(screen.queryByLabelText("随机种子")).not.toBeInTheDocument();
  });

  it("双版使用不同请求标识和同一份提交快照，完成后保留下一稿与焦点", async () => {
    sessionStorage.setItem(key, JSON.stringify({ prompt: "夜幕降临", count: 2, seed: "123" }));
    let finish!: (item: VideoTask) => void;
    const first = new Promise<VideoTask>(resolve => { finish = resolve; });
    const api = makeFakeApi();
    const submit = vi.mocked(api.generate)
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce({ ...makeTasks()[0], id: "second", prompt: "夜幕降临" });
    const { input } = await openCreate(api);
    expect(generate()).toHaveTextContent("×2");
    fireEvent.click(generate());
    expect(submit).toHaveBeenCalled();
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "清晨的海岸" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await act(async () => { finish({ ...makeTasks()[0], id: "first", prompt: "夜幕降临" }); });
    expect(submit).toHaveBeenCalledTimes(2);
    const requests = submit.mock.calls.map(([request]) => request);
    expect(requests[0]).toMatchObject({ prompt: "夜幕降临", seed: "123", profile_id: "p-veo", request_id: expect.any(String) });
    expect(requests[1]).toEqual({ ...requests[0], request_id: expect.any(String) });
    expect(requests[1].request_id).not.toBe(requests[0].request_id);
    expect(screen.getByRole("button", { name: "V2" })).toBeInTheDocument();
    expect(input).toHaveFocus();
    expect(input).toHaveValue("清晨的海岸");
    expect(generate()).not.toHaveTextContent("×2");
    expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({ prompt: "清晨的海岸", versionIds: ["first", "second"] });
  });

  it("同名模型按配置区分，键盘焦点从当前项开始，选择保留真实档案 ID", async () => {
    const api = makeFakeApi();
    const base = makeModels()[0];
    vi.mocked(api.listModels).mockResolvedValue([{ ...base, id: "b" }, { ...base, id: "a" }]);
    sessionStorage.setItem(key, JSON.stringify({ modelId: "a", prompt: "夜景" }));
    await openCreate(api);
    const trigger = screen.getByRole("button", { name: /视频模型 veo/ });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const current = await screen.findByRole("option", { selected: true });
    expect(current).toHaveTextContent("配置 1");
    expect(current).toHaveTextContent("1080p");
    await waitFor(() => expect(current).toHaveFocus());
    fireEvent.keyDown(current, { key: "ArrowUp" });
    const other = screen.getByRole("option", { name: /配置 2/ });
    expect(other).toHaveFocus();
    expect(current).toHaveAttribute("aria-selected", "true");
    fireEvent.click(other);
    await waitFor(() => expect(within(trigger).getByText("配置 2")).toBeVisible());
    expect(JSON.parse(sessionStorage.getItem(key)!).modelId).toBe("b");
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("长列表可按服务搜索，保留禁用原因和管理入口，关闭重开清空搜索", async () => {
    const api = makeFakeApi();
    const base = makeModels()[0];
    vi.mocked(api.listModels).mockResolvedValue(Array.from({ length: 8 }, (_, i) => ({
      ...base, id: `p${i}`, name: `video-${i}`, serviceName: i ? "Studio" : "Cloud",
      unavailableReason: i ? undefined : "暂不可用",
    })));
    await openCreate(api);
    const trigger = screen.getByRole("button", { name: /视频模型 video/ });
    fireEvent.click(trigger);
    const search = await screen.findByRole("searchbox", { name: "搜索视频模型" });
    fireEvent.change(search, { target: { value: "cloud" } });
    expect(screen.getByRole("option", { name: /暂不可用/ })).toBeDisabled();
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByText("没有匹配的模型")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "管理模型" })).toBeEnabled();
    fireEvent.keyDown(search, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("searchbox")).toBeNull());
    fireEvent.click(trigger);
    expect(await screen.findByRole("searchbox")).toHaveValue("");
    expect(screen.getAllByRole("option")).toHaveLength(8);
  });

  it("首次打开直接采用模型可用时长，恢复不兼容草稿时仍提醒核对", async () => {
    const { unmount } = await openCreate();
    expect(screen.queryByText(/调整不支持的参数/)).toBeNull();
    expect(JSON.parse(sessionStorage.getItem(key)!).durationSec).toBe(makeModels()[0].durations[0]);
    unmount();
    sessionStorage.setItem(key, JSON.stringify({ prompt: "夜色", durationSec: 99 }));
    await openCreate();
    expect(await screen.findByText(/调整不支持的参数/)).toBeInTheDocument();
  });

  it("剩余一个任务名额时不接受双版请求", async () => {
    sessionStorage.setItem(key, JSON.stringify({ prompt: "海浪", count: 2 }));
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({
      items: [{ ...makeTasks()[0], status: "running" }], has_more: false, serviceReady: true,
    }) });
    const { input } = await openCreate(api);
    expect(generate()).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("第二版提交失败后仍可查看第一版并保留描述", async () => {
    sessionStorage.setItem(key, JSON.stringify({ prompt: "海浪", count: 2 }));
    const api = makeFakeApi();
    vi.mocked(api.generate).mockResolvedValueOnce({ ...makeTasks()[0], id: "wave", prompt: "海浪" })
      .mockRejectedValueOnce(new ApiError("视频额度不足", 403));
    const { input } = await openCreate(api);
    fireEvent.click(generate());
    expect(await screen.findByText(/视频额度不足/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "放大预览 V1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "V2" })).toBeNull();
    expect(input).toHaveValue("海浪");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "再生成一版" })));
    expect(api.generate).toHaveBeenCalledTimes(3);
  });

  it("在途相同草稿只查看进度，主动再生成才提交一次", async () => {
    const api = makeFakeApi();
    const { input } = await openCreate(api);
    fireEvent.change(input, { target: { value: "山间" } });
    await act(async () => fireEvent.click(generate()));
    fireEvent.click(screen.getByRole("button", { name: "查看生成进度" }));
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(api.generate).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: "另一稿" } });
    expect(generate()).toBeEnabled();
    fireEvent.change(input, { target: { value: "山间" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "再生成一版" })));
    expect(api.generate).toHaveBeenCalledTimes(2);
  });

  it("按下查看进度时任务恰好完成，点击和快捷键都只查看成片", async () => {
    vi.useFakeTimers();
    const api = makeFakeApi();
    const { input } = await openCreate(api);
    fireEvent.change(input, { target: { value: "灯塔" } });
    await act(async () => fireEvent.click(generate()));
    const id = vi.mocked(api.generate).mock.calls[0][0].request_id;
    vi.mocked(api.task).mockResolvedValueOnce({ ...makeTasks()[0], id, prompt: "灯塔" });
    const progress = screen.getByRole("button", { name: "查看生成进度" });
    fireEvent.pointerDown(progress);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    fireEvent.click(progress);
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(api.generate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "查看成片" })).toBeEnabled();
    await act(async () => vi.advanceTimersByTimeAsync(30));
    expect(screen.getByLabelText("放大预览 V1")).toHaveFocus();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "再生成一版" })));
    expect(api.generate).toHaveBeenCalledTimes(2);
  });

  it("回执丢失后刷新只查原编号", async () => {
    const api = makeFakeApi();
    vi.mocked(api.generate).mockRejectedValueOnce(new TypeError("断网"));
    vi.mocked(api.task).mockRejectedValueOnce(new TypeError("断网"));
    const { input, unmount } = await openCreate(api);
    fireEvent.change(input, { target: { value: "林间" } });
    await act(async () => fireEvent.click(generate()));
    const id = vi.mocked(api.generate).mock.calls[0][0].request_id;
    expect(api.task).toHaveBeenCalledWith(id);
    expect(screen.getByText(/未收到提交回执/)).toBeVisible();
    expect(generate()).toBeDisabled();
    unmount();
    await openCreate(api);
    await waitFor(() => expect(api.task).toHaveBeenCalledTimes(2));
    expect(api.task).toHaveBeenLastCalledWith(id);
    expect(api.generate).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/未收到提交回执/)).toBeNull();
  });

  it("输入法确认、普通换行和长按均不提交，组合键只提交一次", async () => {
    const api = makeFakeApi();
    const { input } = await openCreate(api);
    fireEvent.change(input, { target: { value: "晨光" } });
    expect(generate()).toBeEnabled();
    const shortcut = { key: "Enter", ctrlKey: true };
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, shortcut);
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { ...shortcut, keyCode: 229 });
    fireEvent.keyDown(input, { ...shortcut, isComposing: true });
    fireEvent.keyDown(input, { ...shortcut, repeat: true });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(api.generate).not.toHaveBeenCalled();
    fireEvent.keyDown(input, shortcut);
    expect(await screen.findByRole("progressbar", { name: "生成进度" })).toBeInTheDocument();
    expect(api.generate).toHaveBeenCalledTimes(1);
  });

  it.each([{ eligible: false, profile_id: "p-veo" }, { eligible: true, profile_id: "p-wan" }])(
    "预览未授权所选模型时禁止提交 $eligible / $profile_id", async preview => {
      const api = makeFakeApi({ preview: vi.fn().mockResolvedValue({ ...preview, reason: "profile_unavailable" }) });
      const { input } = await openCreate(api);
      fireEvent.change(input, { target: { value: "沙滩" } });
      expect(api.preview).toHaveBeenCalled();
      expect(generate()).toBeDisabled();
      fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
      expect(api.generate).not.toHaveBeenCalled();
    },
  );

  it("灵感仅填入草稿，补充镜头细节可撤销，刷新恢复描述", async () => {
    const api = makeFakeApi();
    const { input, unmount } = await openCreate(api);
    fireEvent.click(screen.getByRole("button", { name: "换个灵感" }));
    const text = input.value;
    expect(text.trim()).not.toBe("");
    expect(screen.queryByRole("button", { name: /润色/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "补充镜头细节" }));
    expect(input).toHaveValue(text);
    expect(screen.getByRole("button", { name: "采用建议" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /景深 ·/ }));
    fireEvent.click(screen.getByRole("button", { name: "采用建议" }));
    expect(input).not.toHaveValue(text);
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    expect(input).toHaveValue(text);
    unmount();
    expect((await openCreate(api)).input).toHaveValue(text);
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("在历史中隐藏唯一版本后仍能撤销并恢复原作品，不调用服务端删除", async () => {
    const task = makeTasks()[0];
    sessionStorage.setItem(key, JSON.stringify({ versionIds: [task.id] }));
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [task], has_more: false, serviceReady: true }) });
    await openCreate(api);
    expect(screen.getByRole("button", { name: "放大预览 V1" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "生成记录" }));
    const drawer = within(await screen.findByRole("dialog", { name: "生成记录" }));
    fireEvent.click(drawer.getByRole("button", { name: "隐藏 V1" }));
    expect(drawer.queryByText(task.prompt)).toBeNull();
    expect(screen.queryByLabelText("放大预览 V1")).toBeNull();
    fireEvent.click(drawer.getByRole("button", { name: "撤销" }));
    expect(drawer.getByText(task.prompt)).toBeInTheDocument();
    fireEvent.click(drawer.getByRole("button", { name: "关闭" }));
    expect(await screen.findByRole("button", { name: "放大预览 V1" })).toBeInTheDocument();
    expect(api.remove).not.toHaveBeenCalled();
  });

  it("按任务标识恢复对比，选中另一侧时交换版本并展示差异", async () => {
    const [a, b] = makeTasks();
    sessionStorage.setItem(key, JSON.stringify({ versionIds: [a.id, b.id], comparisonIds: [b.id, a.id] }));
    await openCreate();
    const left = screen.getByLabelText("左侧版本");
    const right = screen.getByLabelText("右侧版本");
    expect(left).toHaveValue(b.id);
    expect(right).toHaveValue(a.id);
    fireEvent.change(left, { target: { value: a.id } });
    expect(left).toHaveValue(a.id);
    expect(right).toHaveValue(b.id);
    fireEvent.click(screen.getByRole("button", { name: "查看差异" }));
    const diff = within(await screen.findByRole("dialog", { name: "版本对比" }));
    expect(diff.getByRole("row", { name: /画幅/ })).toHaveTextContent("画幅16:99:16");
    expect(diff.getByRole("table")).toHaveTextContent(a.prompt);
    expect(diff.getByRole("table")).toHaveTextContent(b.prompt);
  });

  it("校验 Runway 参考视频的格式、大小和尺寸，确认后只提交参考视频", async () => {
    const model: VideoModelOption = {
      ...makeModels()[0], name: "video-editor", serviceName: "Runway", supportsReferenceVideo: true,
      modes: ["image_to_video"], durations: [5], aspectRatios: ["16:9"], resolutions: ["1080p"],
      supportsAudio: false, supportsEndFrame: false,
    };
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) });
    const { input } = await openCreate(api);
    expect(screen.getByRole("button", { name: "视频编辑" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(input, { target: { value: "把天空改成星空" } });
    const picker = screen.getByLabelText("上传参考视频");
    const select = (file: File) => fireEvent.change(picker, { target: { files: [file] } });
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
    expect(generate()).toBeDisabled();
    fireEvent.click(confirm);
    fireEvent.click(generate());
    await waitFor(() => expect(api.generate).toHaveBeenCalledWith(expect.objectContaining({
      reference_video: "data:video/mp4;base64,bXA0", mode: "image_to_video", confirm_data_boundary: true,
    })));
    expect(vi.mocked(api.generate).mock.calls[0][0]).not.toHaveProperty("first_frame");
    expect(sessionStorage.getItem(key)).not.toContain("data:video");
    expect(await screen.findByText(/V1 · 把天空改成星空/)).toBeInTheDocument();
  });

  it("可灵图生视频的画幅跟随首帧，不提供画幅选择", async () => {
    const model = { ...makeModels()[0], name: "kling-v2-6", fixedParameters: true };
    await openCreate(makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) }));
    expect(screen.getByRole("button", { name: "画幅 16:9" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "图生视频" }));
    expect(screen.getByRole("button", { name: "跟随首帧" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /^画幅/ })).toBeNull();
  });

  it("后端未就绪时如实禁用提交并保留草稿", async () => {
    const api = makeFakeApi({
      preview: vi.fn().mockResolvedValue({
        purpose: "video", eligible: false, profile_id: null, connection_id: null, model_name: null,
        reason: "视频生成接口暂未接入", error: "视频生成接口暂未接入",
      }),
      history: vi.fn().mockResolvedValue({ items: [], has_more: false, serviceReady: false }),
    });
    const { input } = await openCreate(api);
    expect(await screen.findByText(/视频生成后端接口暂未接入/)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "测试草稿" } });
    expect(generate()).toBeDisabled();
    expect(input).toHaveValue("测试草稿");
  });

  it("从作品选首帧后可按建议切换画幅、裁剪构图并提交", async () => {
    const api = makeFakeApi();
    const { input } = await openCreate(api);
    fireEvent.click(screen.getByRole("button", { name: "图生视频" }));
    fireEvent.click(screen.getByRole("button", { name: "选择首帧" }));
    fireEvent.click(await screen.findByRole("button", { name: "竖屏狐狸参考.png" }));
    fireEvent.click(await screen.findByRole("button", { name: "切换为 9:16" }));
    expect(screen.getByRole("button", { name: "画幅 9:16" })).toBeInTheDocument();
    expect(screen.queryByText(/首帧比例更接近/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "预览首帧" }));
    const preview = within(await screen.findByRole("dialog", { name: "首帧预览" }));
    const image = preview.getByRole("img");
    Object.defineProperties(image, { naturalWidth: { value: 900 }, naturalHeight: { value: 1600 } });
    fireEvent.load(image);
    expect(preview.getByText(/900 × 1600 像素/)).toBeVisible();
    fireEvent.click(preview.getByRole("button", { name: "关闭预览" }));
    fireEvent.click(screen.getByRole("button", { name: "裁剪首帧构图" }));
    const cropDialog = screen.getByRole("dialog", { name: "裁剪构图与安全区预检" });
    expect(within(cropDialog).getByText("85% 主体安全区")).toBeInTheDocument();
    fireEvent.click(within(cropDialog).getByRole("button", { name: "应用裁剪" }));
    fireEvent.change(input, { target: { value: "镜头缓缓推进" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /我同意将参考图发送到「Google Veo」/ }));
    fireEvent.click(generate());
    await waitFor(() => expect(api.generate).toHaveBeenCalledWith(expect.objectContaining({
      mode: "image_to_video", profile_id: "p-veo", aspect_ratio: "9:16", confirm_data_boundary: true,
      first_frame: expect.objectContaining({ label: "竖屏狐狸参考.png（已裁剪 9:16）" }),
    })));
  });

  it("模型已停用时禁止提交，不丢草稿", async () => {
    sessionStorage.setItem(key, JSON.stringify({ prompt: "保留草稿" }));
    const model = { ...makeModels()[0], unavailableReason: "此模型已停用，请切换模型。" };
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) });
    const { input } = await openCreate(api);
    expect(await screen.findByText(model.unavailableReason)).toBeInTheDocument();
    expect(input).toHaveValue("保留草稿");
    expect(generate()).toBeDisabled();
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("旧草稿按模型能力修正参数，切换模型后从历史复用原参数提交", async () => {
    const model = inferVideoModelOption({
      id: "p-veo", connection_id: "c-ext", model_name: "veo-3.1", enabled: true, revision: 1,
      video_options: {
        source: "manual", sizeFormat: "resolution", modes: ["text_to_video"], aspectRatios: ["9:16"],
        durations: [6, 12], resolutions: ["768p", "4k"], supportsAudio: false, supportsEndFrame: false, supportsMotionLevel: true,
      },
    });
    sessionStorage.setItem(key, JSON.stringify({
      mode: "image_to_video", durationSec: 8, resolution: "1080p", aspectRatio: "16:9", prompt: "草稿",
    }));
    const api = makeFakeApi({ listModels: vi.fn().mockResolvedValue([model, makeModels()[1]]) });
    const { input } = await openCreate(api);
    expect(input).toHaveValue("草稿");
    expect(screen.getByRole("button", { name: "文生视频" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "画幅 9:16" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "时长 6 秒" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "视频模型 veo-3.1" }));
    fireEvent.click(await screen.findByRole("option", { name: /wan2\.2/ }));
    expect(generate()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "生成记录" }));
    const failedCard = (await within(await screen.findByRole("dialog", { name: "生成记录" })).findByText(makeTasks()[2].prompt)).closest("article")!;
    fireEvent.click(within(failedCard).getByRole("button", { name: /^复用参数/ }));
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    await waitFor(() => expect(input).toHaveValue(makeTasks()[2].prompt));
    expect(screen.getByRole("button", { name: "视频模型 veo-3.1" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "时长 6 秒" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /12 秒/ }));
    fireEvent.click(screen.getByRole("button", { name: /^更多设置/ }));
    fireEvent.click(await screen.findByRole("button", { name: "分辨率 768p" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /4k/ }));
    expect(api.generate).not.toHaveBeenCalled();
    fireEvent.click(generate());
    await waitFor(() => expect(api.generate).toHaveBeenCalledWith(expect.objectContaining({
      profile_id: "p-veo", duration_sec: 12, resolution: "4k", aspect_ratio: "9:16", with_audio: false,
      motion_level: "normal", mode: "text_to_video", prompt: makeTasks()[2].prompt,
    })));
  });

  it("仅支持图生视频的推断模型要求首帧，并提示参数未经验证", async () => {
    const model = inferVideoModelOption({
      id: "p-veo", connection_id: "c-ext", model_name: "custom", enabled: true, revision: 1,
      video_options: {
        source: "inferred", sizeFormat: "auto", modes: ["image_to_video"], aspectRatios: ["1:1"],
        durations: [3], resolutions: ["480p"], supportsAudio: false, supportsEndFrame: false, supportsMotionLevel: false,
      },
    });
    const { input } = await openCreate(makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) }));
    expect(screen.getByText(/custom 的参数由系统推断/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "图生视频" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "文生视频" }));
    expect(screen.getByText("暂无支持该模式的模型，请在设置中配置。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "图生视频" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "选择首帧" })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "花朵绽放" } });
    expect(generate()).toBeDisabled();
    expect(screen.getByText("请添加首帧")).toHaveAttribute("role", "status");
  });

  it("图生视频可用专用画幅，切回文生视频时恢复通用画幅", async () => {
    const model: VideoModelOption = { ...makeModels()[0], aspectRatios: ["16:9", "9:16"], imageAspectRatios: ["16:9", "9:16", "21:9"] };
    await openCreate(makeFakeApi({ listModels: vi.fn().mockResolvedValue([model]) }));
    fireEvent.click(screen.getByRole("button", { name: "图生视频" }));
    fireEvent.click(screen.getByRole("button", { name: "画幅 16:9" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /21:9/ }));
    expect(screen.getByRole("button", { name: "画幅 21:9" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "文生视频" }));
    expect(screen.getByRole("button", { name: "画幅 16:9" })).toBeInTheDocument();
  });

  it("续拍关联在创作页可见，可单独取消", async () => {
    const task = makeTasks()[1];
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [task], has_more: false, serviceReady: true }) });
    await openCreate(api);
    fireEvent.click(screen.getByRole("button", { name: "生成记录" }));
    fireEvent.click(await screen.findByTitle(task.prompt));
    fireEvent.click(await screen.findByRole("button", { name: "续拍" }));
    expect(await screen.findByText("续拍衔接上一镜头")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消续拍关联" }));
    expect(screen.queryByText("续拍衔接上一镜头")).toBeNull();
  });
});

describe("VideoWorkspace 等待与提示词体验", () => {
  const runningTask = (): VideoTask => ({ ...makeTasks()[0], id: "task-run", prompt: "进行中的城市延时", status: "running", progress: 40, elapsedSec: 30 });

  it("未拿到任务编号时提示去服务商核对，不建议重复提交", async () => {
    const task = { ...runningTask(), status: "uncertain", canQuery: false, error: "创建超时，请去服务商核对" };
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [task], serviceReady: true }) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    expect(await screen.findByText(/请去服务商核对/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查询任务状态" })).not.toBeInTheDocument();
    expect(screen.queryByText(/用原参数重试/)).not.toBeInTheDocument();
  });

  it("断网只重查三次，联网按原编号继续查询", async () => {
    vi.useFakeTimers();
    const task = runningTask();
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [task], serviceReady: true }) });
    const offline = new TypeError("网络断开");
    vi.mocked(api.task).mockRejectedValueOnce(offline).mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(screen.getByText(/暂时连不上/)).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(12000));
    expect(api.task).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "查询任务状态" })).toBeEnabled();
    await act(async () => window.dispatchEvent(new Event("online")));
    expect(api.task).toHaveBeenCalledTimes(4);
    expect(api.task).toHaveBeenLastCalledWith(task.id, expect.any(AbortSignal));
    expect(screen.queryByText(/暂时连不上/)).toBeNull();
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("慢查询不重叠，待确认任务只查询原编号并支持失败后恢复", async () => {
    vi.useFakeTimers();
    const task = runningTask();
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [task], serviceReady: true }) });
    let finish!: (item: VideoTask) => void;
    vi.mocked(api.task).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await act(async () => vi.advanceTimersByTimeAsync(9000));
    expect(api.task).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ...task, status: "uncertain", error: "请核对分组" }));
    const check = screen.getByRole("button", { name: "查询任务状态" });
    vi.mocked(api.task).mockRejectedValueOnce(new Error("网络断开"));
    await act(async () => { fireEvent.click(check); fireEvent.click(check); });
    expect(api.task).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/查询失败.*网络断开/)).toBeInTheDocument();
    await act(async () => fireEvent.click(check));
    expect(api.task).toHaveBeenLastCalledWith(task.id);
    expect(screen.queryByRole("button", { name: "查询任务状态" })).not.toBeInTheDocument();
    expect(api.generate).not.toHaveBeenCalled();
  });

  it("formats the card creation time relative to today", () => {
    const now = new Date(2026, 11, 20, 12, 0);
    expect(formatCreatedAt(new Date(2026, 11, 20, 9, 5).toISOString(), now)).toBe("09:05");
    expect(formatCreatedAt(new Date(2026, 11, 19, 23, 30).toISOString(), now)).toBe("昨天 23:30");
    expect(formatCreatedAt(new Date(2026, 11, 16, 18, 20).toISOString(), now)).toBe("12月16日");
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
    await (await historyList()).findByText(/雨夜霓虹街道慢推镜头/);

    fireEvent.click(screen.getByRole("button", { name: "进行中的任务 0/2" }));
    fireEvent.click(await screen.findByRole("switch", { name: "完成时通知我" }));

    await waitFor(() => expect(requestPermission).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("浏览器未允许通知，请在站点设置中开启后重试。")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "完成时通知我" })).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem("tuantuan:video-studio:notify:default")).toBeNull();
  });

  it("shows queued cards as waiting without fabricated start estimates", async () => {
    const queued: VideoTask = { ...runningTask(), id: "task-queued", prompt: "排队中的海边日出", status: "queued", progress: 0, elapsedSec: 0 };
    const api = makeFakeApi({ history: vi.fn().mockResolvedValue({ items: [queued, runningTask()], has_more: false, serviceReady: true }) });
    render(<VideoWorkspace api={api} enabled onOpenSettings={vi.fn()} />);
    const card = (await (await historyList()).findByText("排队中的海边日出")).closest("article")!;
    expect(within(card).getByText("等待空闲通道")).toBeInTheDocument();
    expect(screen.queryByText(/最早|预计|即将完成/)).toBeNull();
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

  it("sends notices to the global toast and returns to the create page when reusing a clip", async () => {
    const manager = Toast.createToastManager<object>();
    const add = vi.spyOn(manager, "add");
    render(
      <Feedback.Provider value={manager}>
        <VideoWorkspace api={makeFakeApi()} enabled accountKey="u2" onOpenSettings={vi.fn()} />
      </Feedback.Provider>,
    );
    const card = (await (await historyList()).findByText("雨夜霓虹街道慢推镜头，电影浅景深。")).closest("article")!;
    fireEvent.click(within(card).getByRole("button", { name: "复用参数" }));
    expect(await screen.findByRole("textbox", { name: "画面描述" })).toHaveValue("雨夜霓虹街道慢推镜头，电影浅景深。");
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: "已将参数与描述填回创作栏，尚未提交生成。" }));
    expect(screen.queryByText("已将参数与描述填回创作栏，尚未提交生成。")).toBeNull();
  });
});
