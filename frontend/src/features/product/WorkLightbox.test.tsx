import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkLightbox } from "./WorkLightbox";
import type { WorkItem } from "./worksApi";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function preview() {
  const work: WorkItem = {
    key: "first", kind: "image", origin: "generated", title: "日落", filename: "sunset.png",
    summary: "", model_name: "测试模型", requested_size: "1:1", width: 512, height: 512,
    size_bytes: 2048, created_at: "2026-02-01T15:00:00Z", conversation_id: 24, task_id: null,
    thumbnail_path: null, download_path: null, starred: false, trashed_at: null,
    project_ref: null, projects: [], versions: [], slides: [],
  };
  const items = [work, { ...work, key: "second", title: "海浪" }, { ...work, key: "third", title: "晚霞" }];
  const actions = { onStartChatWithWork: vi.fn(), onClose: vi.fn(), onOpenConversation: vi.fn(), onStep: vi.fn(), onChooseCover: vi.fn() };
  render(<WorkLightbox
    work={work} index={0} total={3} items={items} projects={null} projectsLoading={false}
    loadBlob={vi.fn()} onEnsureProjects={vi.fn()} onRename={vi.fn()} onToggleStar={vi.fn()}
    onTrash={vi.fn()} onToggleProject={vi.fn()} onNotify={vi.fn()} {...actions}
  />);
  return { work, ...actions };
}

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
