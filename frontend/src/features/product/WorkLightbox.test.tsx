import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { downloadBlob } from "../chat/result-files";
import { clearStudioBlobCache, putAndRetainStudioBlob } from "./studioBlobCache";
import { WorkLightbox } from "./WorkLightbox";
import type { WorkItem } from "./worksApi";

afterEach(() => {
  cleanup();
  clearStudioBlobCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

vi.mock("../chat/result-files", () => ({ downloadBlob: vi.fn() }));

function preview(overrides: Partial<WorkItem> = {}, loadBlob = vi.fn<(path: string) => Promise<Blob>>(), next: Partial<WorkItem> = {}, count = 3) {
  const work: WorkItem = {
    key: "first", kind: "image", origin: "generated", title: "日落", filename: "sunset.png",
    summary: "", model_name: "测试模型", requested_size: "1:1", width: 512, height: 512,
    size_bytes: 2048, created_at: "2026-02-01T15:00:00Z", conversation_id: 24, task_id: null,
    thumbnail_path: null, download_path: null, starred: false, trashed_at: null,
    project_ref: null, projects: [], versions: [], slides: [], ...overrides,
  };
  const items = [work, { ...work, key: "second", title: "海浪", versions: [], thumbnail_path: null, download_path: null, ...next }, { ...work, key: "third", title: "晚霞", versions: [], thumbnail_path: null, download_path: null }];
  for (let i = 3; i < count; i++) items.push({ ...work, key: String(i), title: `作品${i}` });
  const actions = { onStartChatWithWork: vi.fn(), onClose: vi.fn(), onOpenConversation: vi.fn(), onStep: vi.fn(), onChooseCover: vi.fn() };
  render(<WorkLightbox
    work={work} index={0} total={items.length} items={items} projects={null} projectsLoading={false}
    loadBlob={loadBlob} cacheScope="lightbox" apiBase="/api" accessToken="cookie:demo" onEnsureProjects={vi.fn()} onRename={vi.fn()} onToggleStar={vi.fn()}
    onTrash={vi.fn()} onToggleProject={vi.fn()} onNotify={vi.fn()} {...actions}
  />);
  return { work, ...actions };
}

it("uses the active version preview and keeps original bytes for downloads and zoom", async () => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn().mockReturnValueOnce("blob:small").mockReturnValue("blob:large"), revokeObjectURL: vi.fn() }));
  putAndRetainStudioBlob("lightbox", "/small", new Blob(["thumb"]));
  const original = new Blob(["full"]);
  const load = vi.fn((path: string) => path === "/original" ? Promise.resolve(original) : new Promise<Blob>(() => {}));
  preview({ download_path: "/different-cover", versions: [{
    key: "v2", asset_id: "v2", label: "v2", task_id: null, prompt: "", model_name: "", requested_size: "",
    width: 4096, height: 2160, size_bytes: 9000000, created_at: "2026-02-01", thumbnail_path: "/small",
    preview_path: "/preview", file_path: "/original",
  }] }, load);
  expect(screen.getByAltText("日落")).toHaveAttribute("src", "blob:small");
  expect(load.mock.calls.map(([path]) => path)).toEqual(["/preview"]);
  fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
  fireEvent.click(screen.getByRole("button", { name: "下载原图" }));
  await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(original, "日落.png"));
  fireEvent.click(screen.getByRole("button", { name: "放大检视" }));
  await waitFor(() => expect(screen.getByAltText("日落")).toHaveAttribute("src", "blob:large"));
  expect(load).not.toHaveBeenCalledWith("/different-cover", expect.anything());
});

it.each([512, 4096])("only prefetches a preview the next image will use at width %i", async width => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:current", revokeObjectURL: vi.fn() }));
  const load = vi.fn(async (_path: string) => new Blob(["png"]));
  preview({ download_path: "/current" }, load, { versions: [{
    key: "next", asset_id: "next", label: "v1", task_id: null, prompt: "", model_name: "", requested_size: "",
    width, height: 512, size_bytes: 1000, created_at: "2026-02-01", thumbnail_path: "/small",
    preview_path: "/preview", file_path: "/original",
  }] });
  await screen.findByAltText("日落");
  expect(load.mock.calls.map(([path]) => path)).toEqual(width === 512 ? ["/current"] : ["/current", "/preview"]);
});

it("keeps the strip bounded while dragging to a distant work", () => {
  const { onStep } = preview({}, undefined, {}, 1000);
  const strip = screen.getByRole("group", { name: "作品缩略图" });
  const buttons = () => within(strip).getAllByRole("button");
  expect(buttons().length).toBeLessThan(40);
  Object.defineProperty(strip.children[0], "clientWidth", { value: 46 });
  fireEvent.pointerDown(strip, { clientX: 4600, button: 0 });
  fireEvent.pointerMove(strip, { clientX: 0, buttons: 1 });
  fireEvent.scroll(strip);
  expect(within(strip).getByLabelText("第 101 件作品 作品100")).toBeVisible();
  expect(buttons().length).toBeLessThan(40);
  fireEvent.pointerUp(strip);
  expect(onStep).toHaveBeenCalledWith(100);
});

it("uses reading-size slides, recovers on failure and uses originals in fullscreen", async () => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:slide", revokeObjectURL: vi.fn() }));
  const slides = [0, 1].map(index => ({ index, label: String(index), preview_path: `/full/${index}`, display_path: `/display/${index}` }));
  const load = vi.fn(async (path: string) => {
    if (path === "/display/0") throw Error("unavailable");
    return new Blob(["png"]);
  });
  preview({ kind: "presentation", slides }, load);
  const paths = () => load.mock.calls.map(([path]) => path);
  await waitFor(() => expect(paths()).toEqual(["/display/0", "/full/0", "/display/1"]));
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  expect(paths()).not.toContain("/full/1");
  fireEvent.click(screen.getByRole("button", { name: "全屏放映" }));
  await waitFor(() => expect(paths()).toContain("/full/1"));
});

it("prefetches only adjacent slides and reuses them on navigation", async () => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:page", revokeObjectURL: vi.fn() }));
  const slides = Array.from({ length: 6 }, (_, index) => ({ index, label: String(index), preview_path: `/full/${index}`, thumbnail_path: `/thumb/${index}` }));
  const load = vi.fn(async (_path: string) => new Blob(["png"]));
  preview({ kind: "presentation", slides }, load);
  const pages = () => load.mock.calls.map(([path]) => path).filter(path => path.startsWith("/full/"));
  await waitFor(() => expect(pages()).toEqual(["/full/0", "/full/1"]));
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await waitFor(() => expect(pages()).toEqual(["/full/0", "/full/1", "/full/2"]));
  fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
  fireEvent.click(screen.getByRole("button", { name: "查看创作详情" }));
  await waitFor(() => expect(load).toHaveBeenCalledWith("/thumb/4", expect.anything()));
  expect(pages()).toHaveLength(3);
});

it("streams only the active video and revokes the path on fallback", async () => {
  const worker = { scriptURL: `${location.origin}/works-video.js` };
  const service = Object.assign(new EventTarget(), { controller: worker });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { serviceWorker: service }));
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:fallback", revokeObjectURL: vi.fn() }));
  const fetchFile = vi.fn(async () => new Response("abc", { status: 206, headers: { "Content-Range": "bytes 0-2/30" } }));
  vi.stubGlobal("fetch", fetchFile);
  const load = vi.fn(async (_path: string) => new Blob(["movie"]));
  preview({ kind: "video", download_path: "/clip" }, load);
  const player = await screen.findByLabelText("日落", { selector: "video" });
  const path = player.getAttribute("src")!;
  expect(path).toMatch(/^\/works-video\/[\da-f-]+$/);
  expect(load).not.toHaveBeenCalled();
  const port = { postMessage: vi.fn() };
  const request = (path: string) => service.dispatchEvent(Object.assign(new Event("message"), {
    source: worker, ports: [port], data: { type: "works-range", path, range: "bytes=0-2" },
  }));
  request("/works-video/other");
  expect(fetchFile).not.toHaveBeenCalled();
  request(path);
  expect(fetchFile).toHaveBeenCalledWith("/api/clip", expect.objectContaining({ headers: { Range: "bytes=0-2", "X-Tuantuan-Session": "demo" } }));
  await waitFor(() => expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ status: 206 }), expect.any(Array)));
  fireEvent.error(player);
  await waitFor(() => expect(screen.getByLabelText("日落", { selector: "video" })).toHaveAttribute("src", "blob:fallback"));
  request(path);
  expect(fetchFile).toHaveBeenCalledOnce();
  // 已释放的地址立即回复失败，Worker 不必等待超时。
  expect(port.postMessage).toHaveBeenLastCalledWith(null);
});

it("opens from the gallery without zooming and fades before close", () => {
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }));
  const { getByRole } = render(<button className="studio-card">打开</button>);
  getByRole("button").focus();
  const animation = { onfinish: vi.fn() };
  const animate = vi.fn(() => animation);
  Object.defineProperty(HTMLDialogElement.prototype, "animate", { configurable: true, value: animate });
  try {
    const { onClose } = preview();
    expect(animate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭详情" }));
    expect(animate).toHaveBeenCalledWith([{ opacity: 1 }, { opacity: 0 }], expect.any(Object));
    expect(onClose).not.toHaveBeenCalled();
    animation.onfinish();
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    Reflect.deleteProperty(HTMLDialogElement.prototype, "animate");
  }
});

it("shows real source information and restores focus on Escape", () => {
  const { onOpenConversation, onClose, onChooseCover, work } = preview();
  const info = screen.getByRole("button", { name: "作品信息" });
  fireEvent.click(info);
  const panel = screen.getByRole("region", { name: "作品信息" });
  expect(within(panel).getByText("2.0 KB")).toBeVisible();
  expect(within(panel).getByText("测试模型")).toBeVisible();
  const dismiss = within(panel).getByRole("button", { name: "关闭面板" });
  expect(dismiss).toHaveFocus();
  fireEvent.keyDown(dismiss, { key: "Escape" });
  expect(info).toHaveFocus();
  expect(panel).not.toBeVisible();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
  fireEvent.click(screen.getByRole("button", { name: "选择预览封面" }));
  expect(onChooseCover).toHaveBeenCalledWith(work);
  fireEvent.click(info);
  fireEvent.click(screen.getByRole("button", { name: "打开对话 #24" }));
  expect(onOpenConversation).toHaveBeenCalledWith(24);
});

it("opens the composer on demand and hands off a real revision request", () => {
  const { onStartChatWithWork, work } = preview();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "继续创作" }));
  fireEvent.click(screen.getByRole("button", { name: "创作历史" }));
  fireEvent.click(screen.getByRole("button", { name: "对话修改" }));
  const input = screen.getByRole("textbox", { name: "修改要求" });
  fireEvent.change(input, { target: { value: "提亮画面" } });
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  expect(onStartChatWithWork).toHaveBeenCalledWith(work, undefined, "提亮画面");
});

it("selects distant works and snaps after dragging without also activating the pressed item", () => {
  const { onStep } = preview();
  const strip = screen.getByRole("group", { name: "作品缩略图" });
  const buttons = within(strip).getAllByRole("button");
  expect(buttons[0]).toHaveAttribute("aria-current", "true");
  fireEvent.click(buttons[2]);
  expect(onStep).toHaveBeenCalledWith(2);
  Object.defineProperty(buttons[0], "clientWidth", { value: 48 });
  fireEvent.pointerDown(buttons[2], { clientX: 100, button: 0 });
  fireEvent.pointerMove(strip, { clientX: 45, buttons: 1 });
  fireEvent.pointerUp(strip, { clientX: 45 });
  fireEvent.click(buttons[2], { detail: 1 });
  expect(onStep.mock.calls).toEqual([[2], [1]]);
  expect(strip.scrollLeft).toBe(48);
});

it("keeps swipe, pinch and pull-down gestures separate", () => {
  const { onStep, onClose } = preview();
  const canvas = document.querySelector(".work-stage-canvas")!;
  const point = { pointerType: "touch", pointerId: 1, clientX: 120, clientY: 50, button: 0 };
  fireEvent.pointerDown(canvas, point);
  fireEvent.pointerUp(canvas, { ...point, clientX: 40 });
  expect(onStep).toHaveBeenCalledWith(1);
  fireEvent.pointerDown(canvas, point);
  fireEvent.pointerDown(canvas, { ...point, pointerId: 2, clientX: 160 });
  fireEvent.pointerMove(canvas, { ...point, pointerId: 2, clientX: 200 });
  fireEvent.pointerUp(canvas, { ...point, pointerId: 2 });
  fireEvent.pointerUp(canvas, { ...point, clientY: 170 });
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "适应窗口" }));
  fireEvent.pointerDown(canvas, point);
  fireEvent.pointerUp(canvas, { ...point, clientY: 170 });
  expect(onClose).toHaveBeenCalledOnce();
});
