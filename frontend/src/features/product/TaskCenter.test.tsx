import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../../api/client";
import { appRouteHash, parseAppHash } from "../../routing";
import { ExtensionPreviewProvider } from "../extensions/ExtensionPreviewContext";
import { ExtensionsPage } from "../extensions/ExtensionsPage";
import { TaskCenter } from "./TaskCenter";
import { Feedback } from "../../components/ui/Feedback";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const uncertain = {
  kind: "image", id: "receipt", title: "图片生成", status: "outcome_unknown",
  source: { kind: "image", id: "receipt" }, notification_key: "image:receipt:outcome_unknown",
  updated_at: "2026-09-22T08:00:00Z",
};
const running = { ...uncertain, id: "other", title: "演示文稿", status: "running", notification_key: "job:other:running" };

describe("TaskCenter", () => {
  it("uses the same read-only snapshot for tasks and deduplicated notifications", async () => {
    const fetchJson = vi.fn().mockResolvedValue({ items: [uncertain, running], has_more: false });
    const onOpenSource = vi.fn();
    const props = { fetchJson, onOpenSource, onOpenConfirmation: vi.fn(), onClose: vi.fn(), onChange: vi.fn() };
    const view = render(<TaskCenter {...props} view="tasks" />);
    const tasks = screen.getByRole("dialog", { name: "任务中心" });
    expect(await within(tasks).findByText("结果待核实", { exact: false })).toBeVisible();
    expect(within(tasks).getByText("运行中", { exact: false })).toBeVisible();
    fireEvent.click(within(tasks).getByRole("button", { name: "通知" }));
    expect(props.onChange).toHaveBeenCalledWith("notifications");
    view.rerender(<TaskCenter {...props} view="notifications" />);
    const notices = screen.getByRole("dialog", { name: "通知" });
    expect(within(notices).queryByText("演示文稿")).not.toBeInTheDocument();
    expect(within(notices).getByText(/不会自动重新提交/)).toBeVisible();
    fireEvent.click(within(notices).getByRole("button", { name: "查看来源：图片生成" }));
    expect(onOpenSource).toHaveBeenCalledWith(uncertain.source);
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(fetchJson).toHaveBeenCalledWith("/task-center", { signal: expect.any(AbortSignal) });
  });

  it("opens the exact source-less job and submits only the explicit confirmation", async () => {
    let job = {
      id: "job-target", kind: "presentation", status: "waiting_user", request: { topic: "目标任务" },
      cancel_requested: false, stage_id: "approval-stage", revision: 5, prompt: "确认制作目标演示文稿？",
      answer_schema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] },
    };
    const decoy = { ...job, id: "job-other", request: { topic: "另一份演示文稿" } };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/task-center") return Response.json({ items: [
        { ...uncertain, kind: job.kind, id: job.id, title: job.request.topic, status: "awaiting_confirmation", source: null },
      ], has_more: false });
      if (url === "/api/extensions") return Response.json({ extensions: [], connections: [], execution: { available: true, reason: "就绪" } });
      if (url === "/api/execution/status") return Response.json({ available: true, code: "ready", reason: "就绪" });
      if (url === "/api/jobs") return Response.json({ jobs: [decoy] });
      if (url === `/api/jobs/${job.id}`) return Response.json(job);
      if (url === `/api/jobs/${job.id}/events`) return Response.json({ events: [] });
      if (url === `/api/jobs/${job.id}/artifacts`) return Response.json({ artifacts: [] });
      if (url === `/api/jobs/${job.id}/confirm` && init?.method === "POST") {
        job = { ...job, revision: 6, status: "succeeded" };
        return Response.json(job);
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const onOpenConfirmation = vi.fn();
    const onOpenSource = vi.fn();
    const view = render(<TaskCenter view="tasks" fetchJson={createApiClient("/api", "test-session")}
      onOpenConfirmation={onOpenConfirmation} onOpenSource={onOpenSource} onClose={vi.fn()} onChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "处理确认：目标任务" }));
    expect(onOpenConfirmation).toHaveBeenCalledExactlyOnceWith(job.id);
    expect(onOpenSource).not.toHaveBeenCalled();

    const hash = appRouteHash({ section: "settings", page: "extensions", activityJobId: onOpenConfirmation.mock.calls[0][0] });
    expect(hash).toBe("#/settings/extensions?job=job-target");
    const route = parseAppHash(hash);
    if (route?.section !== "settings" || route.page !== "extensions") throw new Error("Expected extensions route");
    view.rerender(<ExtensionPreviewProvider apiBase="/api" accessToken="test-session">
      <ExtensionsPage activityJobId={route.activityJobId} />
    </ExtensionPreviewProvider>);
    const approve = await screen.findByRole("button", { name: "确认继续" });
    const detail = screen.getByRole("group", { name: "任务详情" });
    await waitFor(() => expect(detail).toHaveFocus());
    expect(within(detail).getByText(job.prompt)).toBeVisible();
    expect(screen.getByRole("button", { name: /目标任务/, pressed: true })).toBeVisible();
    expect(screen.getByRole("button", { name: /另一份演示文稿/, pressed: false })).toBeVisible();
    const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(writes()).toHaveLength(0);
    fireEvent.click(approve);
    expect(approve).toBeDisabled();
    fireEvent.click(approve);
    expect(await within(screen.getByRole("group", { name: "任务详情" })).findByText("已完成")).toBeVisible();
    expect(screen.queryByRole("button", { name: "确认继续" })).not.toBeInTheDocument();
    expect(writes()).toHaveLength(1);
    expect(writes()[0][0]).toBe(`/api/jobs/${job.id}/confirm`);
    expect(JSON.parse(String(writes()[0][1]?.body))).toEqual({ stage_id: "approval-stage", revision: 5, answer: { approved: true } });
  });

  it("does not display the previous session snapshot when the API client changes", async () => {
    const first = vi.fn().mockResolvedValue({ items: [uncertain, { ...uncertain, id: "duplicate" }], has_more: false });
    const next = vi.fn().mockResolvedValue({ items: [], has_more: false });
    const props = { view: "notifications" as const, onOpenSource: vi.fn(), onOpenConfirmation: vi.fn(), onClose: vi.fn(), onChange: vi.fn() };
    const view = render(<TaskCenter {...props} fetchJson={first} />);
    const panel = within(screen.getByRole("dialog", { name: "通知" }));
    await panel.findByText("图片生成");
    expect(panel.getAllByRole("listitem")).toHaveLength(1);
    view.rerender(<TaskCenter {...props} fetchJson={next} />);
    expect(panel.getByRole("status")).toHaveTextContent("正在读取");
    expect(panel.queryByText("图片生成")).not.toBeInTheDocument();
    expect(await panel.findByText("当前没有任务状态通知。")).toBeVisible();
  });

  it("routes awaiting_confirmation tasks with a chat source back to the source workflow", async () => {
    const onOpenConfirmation = vi.fn();
    const onOpenSource = vi.fn();
    const fetchJson = vi.fn().mockResolvedValue({
      items: [{
        kind: "ppt.generate",
        id: "job-ppt-1",
        title: "PPT 制作",
        status: "awaiting_confirmation",
        source: { kind: "chat", id: "42" },
        notification_key: "ppt.generate:job-ppt-1:awaiting_confirmation",
        updated_at: "2026-09-22T08:00:00Z",
      }],
      has_more: false,
    });
    render(
      <TaskCenter
        view="tasks"
        fetchJson={fetchJson}
        onOpenConfirmation={onOpenConfirmation}
        onOpenSource={onOpenSource}
        onClose={vi.fn()}
        onChange={vi.fn()}
      />
    );
    fireEvent.click(await screen.findByRole("button", { name: "处理确认：PPT 制作" }));
    expect(onOpenSource).toHaveBeenCalledExactlyOnceWith({ kind: "chat", id: "42" });
    expect(onOpenConfirmation).not.toHaveBeenCalled();
  });

  it("routes watched tasks transitioning to awaiting_confirmation with a source back to source", async () => {
    vi.useFakeTimers();
    const onOpenConfirmation = vi.fn();
    const onOpenSource = vi.fn();
    const update = vi.fn();
    const close = vi.fn();
    const feedbackManager = { add: vi.fn(), update, close } as never;
    const fetchJson = vi.fn()
      .mockResolvedValueOnce({
        items: [{
          kind: "ppt.generate",
          id: "job-ppt-2",
          title: "PPT 制作",
          status: "running",
          source: { kind: "chat", id: "99" },
          notification_key: "ppt.generate:job-ppt-2:running",
          updated_at: "2026-09-22T08:00:00Z",
        }],
        has_more: false,
      })
      .mockResolvedValueOnce({
        items: [{
          kind: "ppt.generate",
          id: "job-ppt-2",
          title: "PPT 制作",
          status: "awaiting_confirmation",
          source: { kind: "chat", id: "99" },
          notification_key: "ppt.generate:job-ppt-2:awaiting_confirmation",
          updated_at: "2026-09-22T08:01:00Z",
        }],
        has_more: false,
      });

    render(
      <Feedback.Provider value={feedbackManager}>
        <TaskCenter
          view="tasks"
          fetchJson={fetchJson}
          onOpenConfirmation={onOpenConfirmation}
          onOpenSource={onOpenSource}
          onClose={vi.fn()}
          onChange={vi.fn()}
        />
      </Feedback.Provider>
    );

    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "关注进度" }));
    const toastConfig = (feedbackManager as unknown as { add: ReturnType<typeof vi.fn> }).add.mock.calls[0][0];
    render(<Feedback.Provider value={feedbackManager}>{toastConfig.title}</Feedback.Provider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(update).toHaveBeenCalledTimes(1);
    const updated = update.mock.calls[0][1];
    expect(updated.actionProps.children).toBe("处理确认");
    updated.actionProps.onClick();
    expect(close).toHaveBeenCalledWith("watch:ppt.generate:job-ppt-2");
    expect(onOpenSource).toHaveBeenCalledExactlyOnceWith({ kind: "chat", id: "99" });
    expect(onOpenConfirmation).not.toHaveBeenCalled();
  });
});
