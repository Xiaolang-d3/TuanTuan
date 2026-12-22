import { Feedback } from "../../components/ui/Feedback";
import { useContext, useEffect, useRef, useState } from "react";
import { ActionButton } from "../../components/ui/ActionButton";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "../../components/ui/Dialog";
import type { FetchCreationJson } from "./creationRecordsApi";
import "./TaskCenter.css";

const statuses = {
  queued: "排队中", running: "运行中", awaiting_confirmation: "待确认", completed: "已完成",
  failed: "失败", outcome_unknown: "结果待核实", cancelled: "已取消", interrupted: "已中断",
};
export type TaskCenterView = "tasks" | "notifications";
export type TaskSource = { kind: "image" | "video" | "chat"; id: string };
type TaskItem = {
  kind: string; id: string; title: string; status: keyof typeof statuses; updated_at: string;
  source: TaskSource | null; notification_key: string;
};
type TaskSnapshot = { items: TaskItem[]; has_more: boolean };
const formatter = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

// 仅在用户主动关注时读取状态。关闭通知或切换账户会卸载组件并终止请求。
function TaskWatch({ task, fetchJson, onOpenSource, onOpenConfirmation }: {
  task: TaskItem; fetchJson: FetchCreationJson; onOpenSource: (source: TaskSource) => void;
  onOpenConfirmation: (jobId: string) => void;
}) {
  const feedback = useContext(Feedback)!;
  const [status, setStatus] = useState(task.status);
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  useEffect(() => {
    if (!visible) return;
    const id = "watch:" + task.kind + ":" + task.id;
    const controller = new AbortController();
    const { signal } = controller;
    const action = (children: string, open: () => void) => ({ children, onClick: () => { feedback.close(id); open(); } });
    function refresh() {
      void fetchJson<TaskSnapshot>("/task-center", { signal }).then(snapshot => {
        if (signal.aborted) return;
        const item = snapshot.items.find(item => item.id === task.id && item.kind === task.kind);
        if (item && ["queued", "running"].includes(item.status)) {
          setStatus(item.status);
          timer = window.setTimeout(refresh, 5000);
          return;
        }
        const source = item?.source;
        const done = item?.status === "completed";
        feedback.update(id, {
          title: task.title + " · " + (item ? statuses[item.status] : "已不在近期任务中"),
          type: done ? "success" : "error", timeout: 10000,
          actionProps: item?.status === "awaiting_confirmation"
            ? action("处理确认", () => (source ? onOpenSource(source) : onOpenConfirmation(task.id)))
            : source ? action(done ? "查看结果" : "查看来源", () => onOpenSource(source)) : undefined
        });
      }, () => {
        if (signal.aborted) return;
        feedback.update(id, { type: "error", title: "暂时无法读取任务进度", timeout: 0,
          actionProps: { children: "重试", onClick: () => feedback.add({ id, type: "loading", timeout: 0,
            title: <TaskWatch {...{ task, fetchJson, onOpenSource, onOpenConfirmation }} />, actionProps: undefined }) } });
      });
    }
    let timer = window.setTimeout(refresh, 3000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [visible, task, fetchJson, feedback, onOpenSource, onOpenConfirmation]);
  return <>{task.title} · {statuses[status]}</>;
}

/** 展示任务或通知，并将来源和待确认任务的打开操作交给调用方。 */
export function TaskCenter({ view, focusKey, fetchJson, onClose, onChange, onOpenSource, onOpenConfirmation }: {
  view: TaskCenterView; focusKey?: string | null; fetchJson: FetchCreationJson; onClose: () => void;
  onChange: (view: TaskCenterView) => void; onOpenSource: (source: TaskSource) => void;
  onOpenConfirmation: (jobId: string) => void;
}) {
  const feedback = useContext(Feedback);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ client: FetchCreationJson; attempt: number; snapshot?: TaskSnapshot }>();
  const focused = useRef<string | null>(null);
  const current = result?.client === fetchJson && result.attempt === attempt ? result : undefined;
  const snapshot = current?.snapshot;
  const title = view === "tasks" ? "任务中心" : "通知";
  useEffect(() => {
    const controller = new AbortController();
    fetchJson<TaskSnapshot>("/task-center", { signal: controller.signal }).then(snapshot => {
      if (!controller.signal.aborted) setResult({ client: fetchJson, attempt, snapshot });
    }, () => {
      if (!controller.signal.aborted) setResult({ client: fetchJson, attempt });
    });
    return () => controller.abort();
  }, [fetchJson, attempt]);
  const items = view === "tasks" ? snapshot?.items ?? [] : Array.from(new Map(
    (snapshot?.items ?? []).filter(item => !["queued", "running"].includes(item.status))
      .map(item => [item.notification_key, item] as const),
  ).values());
  const focusTarget = focusKey ? items.find(item => item.id === focusKey) : undefined;
  const targetRow = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (!focusTarget || focused.current === focusTarget.id) return;
    const row = targetRow.current;
    if (!row) return;
    focused.current = focusTarget.id;
    row.focus();
    row.scrollIntoView({ block: "nearest" });
  }, [focusTarget]);

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="task-center" backdropClassName="task-center-backdrop">
      <header className="task-center-header">
        <div><DialogTitle>{title}</DialogTitle><DialogDescription>{focusTarget?.status === "awaiting_confirmation" ? "已定位到首页所选任务，点击“处理确认”可查看确认要求。" : focusTarget ? "已定位到首页所选任务。" : "查看后台任务、图片和视频生成记录。打开来源不会重新提交任务。"}</DialogDescription></div>
        <DialogClose className="ui-button ui-button-secondary ui-button-sm">关闭</DialogClose>
      </header>
      {focusTarget && <p className="task-center-located" role="status">已定位：{focusTarget.title}</p>}
      <div className="task-center-controls">
        <div role="group" aria-label="查看任务状态">
          <ActionButton size="sm" aria-pressed={view === "tasks"} onClick={() => onChange("tasks")}>任务</ActionButton>
          <ActionButton size="sm" aria-pressed={view === "notifications"} onClick={() => onChange("notifications")}>通知</ActionButton>
        </div>
        <ActionButton size="sm" disabled={!current} onClick={() => setAttempt(value => value + 1)}>刷新</ActionButton>
      </div>
      {!current ? <p role="status">正在读取…</p> : !snapshot ? <p role="alert">暂时无法读取任务，请刷新重试。</p> : <>
        {items.length > 0 ? <ul className="task-center-list">{items.map(item => {
          const time = new Date(item.updated_at);
          const source = item.source;
          const selected = focusTarget?.id === item.id;
          return <li key={view === "tasks" ? `${item.kind}:${item.id}` : item.notification_key} ref={selected ? targetRow : undefined} tabIndex={-1} aria-current={selected ? "true" : undefined} className={selected ? "task-center-row task-center-row-selected" : "task-center-row"}>
            <div>
              <strong>{item.title}</strong>
              <small>{statuses[item.status] ?? "状态未识别"}{!Number.isNaN(time.getTime()) && <> · <time dateTime={item.updated_at}>{formatter.format(time)}</time></>}</small>
              {feedback && ["running", "queued"].includes(item.status) && <button type="button" className="task-watch"
                onClick={() => {
                  feedback.add({ id: "watch:" + item.kind + ":" + item.id, type: "loading", timeout: 0,
                    title: <TaskWatch task={item} {...{ fetchJson, onOpenSource, onOpenConfirmation }} /> });
                  onClose();
                }}>关注进度</button>}
              {item.status === "outcome_unknown" && <p>先查看来源核实结果，团团不会自动重新提交。</p>}
            </div>
            {item.status === "awaiting_confirmation" ? (
              <ActionButton
                size="sm"
                variant="primary"
                aria-label={`处理确认：${item.title}`}
                onClick={() => (source ? onOpenSource(source) : onOpenConfirmation(item.id))}
              >
                处理确认
              </ActionButton>
            ) : source && <ActionButton size="sm" aria-label={`查看来源：${item.title}`} onClick={() => onOpenSource(source)}>查看来源</ActionButton>}
          </li>;
        })}</ul> : <p>{view === "tasks" ? "还没有任务。" : "当前没有任务状态通知。"}</p>}
        {snapshot.has_more && <p>这里只显示优先处理和近期的任务。可到原工作区查看完整记录。</p>}
      </>}
    </DialogContent>
  </Dialog>;
}
