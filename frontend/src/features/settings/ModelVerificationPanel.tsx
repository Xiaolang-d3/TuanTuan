import { useEffect, useRef, useState } from "react";
import { ActionButton, StatusBadge } from "../../components/ui";
import { readStorageItem, writeStorageItem } from "../../storage";
import { ModelSettingsDialog } from "./ModelSettingsDialog";
import type { VideoOptions } from "../../types";
import { verifyModel } from "./modelVerification";

const labels = { chat: "文本", vision: "图像理解", image: "图片生成", video: "视频生成" };
const states = { verified: "已验证", failed: "验证失败", uncertain: "待确认", accepted: "已受理", pending: "验证中" };
const tones = { verified: "success", failed: "danger", uncertain: "warning", accepted: "info", pending: "info" } as const;
type Purpose = keyof typeof labels;
type Result = { status: keyof typeof states; time: number; message: string; taskId?: string };
type Results = Partial<Record<Purpose, Result>>;
type Props = {
  videoOptions?: VideoOptions;
  name: string; profileId: string; storageKey?: string; purposes: Purpose[];
  fetchJson: Parameters<typeof verifyModel>[0]; disabled: boolean; onReload: () => Promise<void>;
};

function savedResults(key?: string): Results {
  const value = key && readStorageItem(key);
  if (!value) return {};
  try {
    const data = JSON.parse(value);
    return Object.fromEntries(Object.keys(labels).flatMap(purpose => {
      const item = data?.[purpose];
      return item && Object.hasOwn(states, item.status) && Number.isFinite(item.time) && typeof item.message === "string" &&
        (item.taskId === undefined || typeof item.taskId === "string") ? [[purpose, item]] : [];
    }));
  } catch { return {}; }
}

/** 按当前用户和模型配置展示实测记录。只在用户确认后请求指定用途，查询已有任务不会重新生成。 */
export function ModelVerificationPanel({ name, profileId, storageKey, purposes, fetchJson, disabled, onReload, videoOptions }: Props) {
  const [records, setRecords] = useState(() => savedResults(storageKey));
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(purposes[0]);
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState<Purpose>();
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  if (!purposes.length) return null;
  const purpose = purposes.includes(selected) ? selected : purposes[0];
  const current = records[purpose];
  const media = purpose === "image" || purpose === "video";
  const resume = current?.taskId;
  const unavailable = purpose === "video" && !resume && videoOptions?.unavailableReason;
  const imageOnly = purpose === "video" && videoOptions && !videoOptions.modes.includes("text_to_video") && !resume;
  const params = {
    duration_sec: videoOptions ? Math.min(...videoOptions.durations) : 5,
    resolution: videoOptions?.resolutions[0] ?? "720p",
    aspect_ratio: videoOptions?.aspectRatios[0] ?? "16:9",
  };

  function record(result: Omit<Result, "time">) {
    const next = { ...records, [purpose]: { ...result, time: Date.now() } };
    setRecords(next);
    if (storageKey) writeStorageItem(storageKey, JSON.stringify(next));
  }

  async function run() {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setRunning(purpose);
    setConfirming(false);
    // 页面关闭后保留已受理的任务编号，再次进入只查询进度，避免重复扣费。
    let taskId = resume;
    const result = await verifyModel(fetchJson, profileId, purpose, id => {
      taskId = id;
      record({ status: "accepted", taskId: id, message: "任务已受理，等待生成完成。可在工作台查看进度。" });
    }, controller.signal, resume, id => {
      taskId = id;
      record({ status: "uncertain", taskId: id, message: "请求已发出，尚未确认是否受理。请先查询进度，避免重复计费。" });
    }, params);
    if (controller.signal.aborted) return;
    record({ ...result, taskId: result.status === "uncertain" ? taskId : undefined });
    request.current = null;
    setRunning(undefined);
    if (purpose === "vision") await onReload();
  }

  return <div className="unified-row-meta">
    {purposes.map(type => {
      const status = running === type && !records[type]?.taskId ? "pending" : records[type]?.status;
      return <StatusBadge key={type} tone={status ? tones[status] : "neutral"}>{`${labels[type]} · ${status ? states[status] : "未验证"}`}</StatusBadge>;
    })}
    <ActionButton size="sm" variant="ghost" ref={trigger} aria-label={`测试能力 ${name}`} onClick={() => setOpen(true)}>测试能力</ActionButton>
    {open && <ModelSettingsDialog title="测试能力" open trigger={trigger} onClose={() => { setOpen(false); setConfirming(false); }}>
      <div className="model-verification">
        <strong>{name}</strong>
        {purposes.length > 1 && <div className="unified-actions">{purposes.map(type =>
          <ActionButton key={type} size="sm" aria-pressed={purpose === type} variant={purpose === type ? "primary" : "secondary"}
            disabled={Boolean(running)} onClick={() => { setSelected(type); setConfirming(false); }}>{labels[type]}</ActionButton>)}
        </div>}
        <div role="status">
          {running && current?.status !== "accepted" ? "正在测试，请稍候…" : current ? <>
            <b>{labels[purpose]} · {states[current.status]}</b> <time>{new Date(current.time).toLocaleString()}</time>
            <p>{current.message}</p>
          </> : `${labels[purpose]} · 未验证`}
        </div>
        {unavailable ? <p>{unavailable}</p> : imageOnly ? <p>此模型仅支持图生视频，请前往视频工作台选择首帧后测试。</p> : resume ? <p>仅查询已有任务，不会再次提交生成请求。</p> : <p>
          {media ? `将实际生成${purpose === "video" ? `一段 ${params.duration_sec} 秒的 ${params.resolution} 视频（${params.aspect_ratio}）` : "一张图片"}，结果会保存在工作台历史记录中。关闭窗口不会取消已提交的任务。` : `将发送${purpose === "vision" ? "一张测试图片" : "一条测试消息"}。`}
          {purpose === "video" && videoOptions?.sizeFormat === "auto" && "实际分辨率由服务决定。"}
          调用服务可能产生费用，按服务商定价计费。
        </p>}
        {confirming && <b>确认向此服务提交一次{labels[purpose]}请求？</b>}
        <div className="unified-actions">
          <ActionButton onClick={() => { setConfirming(false); setOpen(false); }}>{running || current ? "关闭" : "取消"}</ActionButton>
          {resume && !running && <ActionButton onClick={() => {
            record({ status: "uncertain", message: "已停止跟踪，原任务不会取消。重新测试可能另行计费，请先核对工作台。" });
            setConfirming(false);
          }}>停止跟踪</ActionButton>}
          <ActionButton variant="primary" disabled={disabled || Boolean(running) || Boolean(unavailable) || imageOnly} onClick={() => {
            if (media && !resume && !confirming) return setConfirming(true);
            void run();
          }}>{running ? "验证中…" : resume ? "查询进度" : confirming ? "确认生成并测试" : current ? "重新测试" : "开始测试"}</ActionButton>
        </div>
      </div>
    </ModelSettingsDialog>}
  </div>;
}
