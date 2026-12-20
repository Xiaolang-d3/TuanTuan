import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Film, ImagePlus, LoaderCircle, RefreshCw, Settings, Sparkles, X } from "lucide-react";
import type { createApiClient } from "../../api/client";
import { downloadBlob } from "../chat/result-files";
import { createVideoStudioApi, type VideoOptions, type VideoStatus, type VideoTask, type VideoShotInput, type VideoStudioApi } from "./videoStudioApi";
import "./VideoWorkspace.css";

type VideoWorkspaceProps = {
  apiBase: string;
  accessToken: string;
  fetchJson: ReturnType<typeof createApiClient>;
  ready: boolean;
  active?: boolean;
  onOpenSettings: () => void;
};

const statusLabels: Record<VideoStatus, string> = {
  draft: "草稿", queued: "排队中", preparing: "准备中", generating: "生成中", post_processing: "处理中",
  ready: "已完成", failed: "失败", cancelled: "已取消", uncertain: "待确认",
};

function errorText(error: unknown) {
  if (error instanceof Error && error.message) return error.message;
  return "视频任务暂时不可用，请稍后重试";
}

function MediaPreview({ api, task }: { api: VideoStudioApi; task: VideoTask }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!task.video_asset_id) return;
    const controller = new AbortController();
    let objectUrl = "";
    setUrl("");
    setError("");
    void api.file(task.video_asset_id, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(caught => {
      if (!controller.signal.aborted) setError(errorText(caught));
    });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [api, task.video_asset_id]);
  if (error) return <div className="video-media-error" role="alert">{error}<button type="button" onClick={() => setError("")}><RefreshCw size={14} />重试</button></div>;
  if (!url) return <div className="video-media-placeholder"><LoaderCircle className="spin" size={24} />正在准备预览…</div>;
  return <video className="video-media" controls preload="metadata" src={url} aria-label={task.prompt} />;
}

function TaskCard({ api, task, onRetry, onCancel }: { api: VideoStudioApi; task: VideoTask; onRetry: (task: VideoTask) => void; onCancel: (task: VideoTask) => void }) {
  return <article className="video-task-card">
    <div className="video-task-card-header"><span className={`video-status video-status-${task.status}`}>{statusLabels[task.status]}</span><time dateTime={task.updated_at}>{new Date(task.updated_at).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short" })}</time></div>
    <p>{task.prompt}</p>
    <div className="video-task-meta"><span>{task.mode === "text-to-video" ? "文生视频" : "图生视频"}</span><span>{task.duration_seconds}s</span><span>{task.resolution}</span></div>
    {task.status === "ready" && task.video_asset_id ? <MediaPreview api={api} task={task} /> : null}
    {task.error ? <p className="video-task-error" role="alert">{task.error}</p> : null}
    <div className="video-task-actions">
      {task.status === "ready" && task.video_asset_id ? <button type="button" onClick={() => void api.file(task.video_asset_id!).then(blob => downloadBlob(blob, `video-${task.id}.mp4`))}><Download size={14} />下载视频</button> : null}
      {task.status === "failed" || task.status === "uncertain" ? <button type="button" onClick={() => onRetry(task)}><RefreshCw size={14} />重试任务</button> : null}
      {["queued", "preparing", "generating", "post_processing"].includes(task.status) ? <button type="button" onClick={() => onCancel(task)}><X size={14} />取消</button> : null}
    </div>
  </article>;
}

export function VideoWorkspace({ apiBase, accessToken, fetchJson, ready, active = true, onOpenSettings }: VideoWorkspaceProps) {
  const api = useMemo(() => createVideoStudioApi(apiBase, accessToken, fetchJson), [apiBase, accessToken, fetchJson]);
  const [options, setOptions] = useState<VideoOptions | null>(null);
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<VideoShotInput["mode"]>("text-to-video");
  const [duration, setDuration] = useState(5);
  const [resolution, setResolution] = useState("1280x720");
  const [aspectRatio, setAspectRatio] = useState("16:9");
  const [modelName, setModelName] = useState("");
  const [tasks, setTasks] = useState<VideoTask[]>([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const requestIds = useRef(new Map<string, string>());

  useEffect(() => {
    if (!active || !ready) return;
    const controller = new AbortController();
    setLoading(true);
    void Promise.all([api.options(controller.signal), api.history(controller.signal)]).then(([nextOptions, history]) => {
      if (controller.signal.aborted) return;
      setOptions(nextOptions);
      setTasks(history.items);
      setModelName(nextOptions.models[0]?.id ?? "");
      setError("");
    }).catch(caught => { if (!controller.signal.aborted) setError(errorText(caught)); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [active, ready, api]);

  useEffect(() => {
    const pending = tasks.filter(task => ["queued", "preparing", "generating", "post_processing"].includes(task.status));
    if (!active || !pending.length) return;
    const timer = window.setTimeout(() => {
      void Promise.all(pending.map(task => api.completion(task.id))).then(next => setTasks(current => current.map(task => next.find(item => item.id === task.id) ?? task))).catch(() => undefined);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [active, api, tasks]);

  async function generate() {
    if (!prompt.trim() || busy) return;
    setBusy(true); setError("");
    try {
      let project = (await api.projects()).items[0];
      if (!project) project = await api.createProject(prompt.trim().slice(0, 40));
      const shot = await api.createShot(project.id, { prompt: prompt.trim(), mode, duration_seconds: duration, resolution, aspect_ratio: aspectRatio, model_name: modelName });
      const requestId = crypto.randomUUID();
      requestIds.current.set(shot.id, requestId);
      const generated = await api.generate(shot.id, requestId);
      const next = await api.task(generated.id);
      setTasks(current => [next, ...current.filter(task => task.id !== next.id)]);
      setPrompt("");
    } catch (caught) {
      setError(errorText(caught));
    } finally { setBusy(false); }
  }

  async function retry(task: VideoTask) {
    try { const next = await api.retry(task.id); setTasks(current => current.map(item => item.id === task.id ? next : item)); } catch (caught) { setError(errorText(caught)); }
  }
  async function cancel(task: VideoTask) {
    try { const next = await api.cancel(task.id); setTasks(current => current.map(item => item.id === task.id ? next : item)); } catch (caught) { setError(errorText(caught)); }
  }

  if (!ready) return <section className="video-workspace" aria-label="视频工作台"><div className="video-workspace-loading"><LoaderCircle className="spin" />正在连接视频工作台…</div></section>;
  return <section className="video-workspace" aria-label="视频工作台">
    <header className="video-workspace-header"><div><p className="video-eyebrow">VIDEO STUDIO</p><h1>视频生成工作台</h1><p>从一个镜头开始，把创意快速变成可预览的视频。</p></div><button type="button" onClick={onOpenSettings}><Settings size={16} />模型设置</button></header>
    <div className="video-workspace-grid">
      <form className="video-composer" onSubmit={event => { event.preventDefault(); void generate(); }}>
        <div className="video-composer-title"><Sparkles size={18} /><h2>新建镜头</h2></div>
        <label>生成方式<div className="video-segmented"><button type="button" className={mode === "text-to-video" ? "active" : ""} onClick={() => setMode("text-to-video")}><Film size={15} />文生视频</button><button type="button" className={mode === "image-to-video" ? "active" : ""} onClick={() => setMode("image-to-video")}><ImagePlus size={15} />图生视频</button></div></label>
        {mode === "image-to-video" ? <p className="video-hint">首版先保留图生视频参数，参考图资产接入后即可直接选择。</p> : null}
        <label>描述画面<textarea value={prompt} onChange={event => setPrompt(event.target.value)} placeholder="例如：黄昏海边，一只白色小狗迎着风奔跑，镜头低角度跟拍，电影感" rows={6} maxLength={8000} /></label>
        <div className="video-form-row"><label>模型<select value={modelName} onChange={event => setModelName(event.target.value)}><option value="">服务端默认模型</option>{options?.models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}</select></label><label>时长<select value={duration} onChange={event => setDuration(Number(event.target.value))}>{(options?.durations ?? [5, 10]).map(value => <option key={value} value={value}>{value} 秒</option>)}</select></label></div>
        <div className="video-form-row"><label>画幅<select value={aspectRatio} onChange={event => setAspectRatio(event.target.value)}><option value="16:9">横屏 16:9</option><option value="9:16">竖屏 9:16</option><option value="1:1">方形 1:1</option></select></label><label>分辨率<select value={resolution} onChange={event => setResolution(event.target.value)}>{(options?.resolutions ?? ["1280x720"]).map(value => <option key={value} value={value}>{value}</option>)}</select></label></div>
        {error ? <p className="video-form-error" role="alert">{error}</p> : null}
        {!options?.provider_configured && !loading ? <p className="video-provider-warning" role="status">服务端还未配置视频模型地址，当前可以保存镜头，生成会在配置完成后启用。</p> : null}
        <button className="video-generate-button" type="submit" disabled={busy || !prompt.trim()}>{busy ? <LoaderCircle className="spin" size={17} /> : <Sparkles size={17} />}{busy ? "正在提交…" : "生成视频"}</button>
      </form>
      <div className="video-queue"><div className="video-queue-header"><div><p className="video-eyebrow">RECENT JOBS</p><h2>任务与预览</h2></div><span>{tasks.length} 个任务</span></div>{loading ? <div className="video-workspace-loading"><LoaderCircle className="spin" />正在读取任务…</div> : tasks.length ? tasks.map(task => <TaskCard key={task.id} api={api} task={task} onRetry={retry} onCancel={cancel} />) : <div className="video-empty-state"><Film size={28} /><h3>还没有视频</h3><p>写下第一个镜头描述，生成结果会出现在这里。</p></div>}</div>
    </div>
  </section>;
}
