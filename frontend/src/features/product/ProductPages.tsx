import { Clapperboard, Download, RefreshCw, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActionButton } from "../../components/ui";
import { downloadBlob } from "../chat/result-files";
import { createVideoApi, type VideoTask, type VideoVariant } from "./videoApi";
import "./product-pages.css";

export { WorksPage } from "./WorksPage";

type VideoApi = ReturnType<typeof createVideoApi>;
type Options = Awaited<ReturnType<VideoApi["options"]>>;
type Props = {
  apiBase: string;
  accessToken: string;
  ready: boolean;
  jobId?: string | null;
  onOpenSettings: () => void;
};

const modes = { text: "文生视频", image: "图生视频", video: "视频生视频" };
const statuses = {
  queued: "排队中", running: "生成中", succeeded: "已完成", failed: "生成失败", cancelled: "已停止跟踪", interrupted: "任务中断",
};
const uploads = {
  image: { types: ["image/jpeg", "image/png"], limit: 10, hint: "JPG / PNG", label: "参考图片" },
  video: { types: ["video/mp4"], limit: 32, hint: "MP4", label: "参考视频" },
};
const durationText = (seconds: number) => seconds ? `${seconds} 秒` : "跟随原视频";
const ratioText = (ratio: string, mode: VideoVariant["mode"]) => ratio === "source" ? (mode === "video" ? "跟随原视频" : "跟随原图") : ratio;
const active = (task: VideoTask) => task.status === "queued" || task.status === "running";

function Media({ blob, label }: { blob: Blob; label: string }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const src = URL.createObjectURL(blob);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [blob]);
  if (!url) return null;
  return blob.type.startsWith("image/") ? <img src={url} alt={label} /> : <video controls playsInline src={url} aria-label={label} />;
}

function VideoResult({ api, task }: { api: VideoApi; task: VideoTask }) {
  const [blob, setBlob] = useState<Blob>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!task.artifact_id) return;
    const controller = new AbortController();
    setError("");
    api.file(task.artifact_id, task.version, controller.signal).then(setBlob).catch(reason => {
      if (!controller.signal.aborted) setError(reason.message);
    });
    return () => controller.abort();
  }, [api, task.artifact_id, task.version, reload]);
  if (error) return <div role="alert">{error} <ActionButton onClick={() => setReload(n => n + 1)}>重新加载视频</ActionButton></div>;
  if (!blob) return <span role="status">正在加载视频…</span>;
  return <>
    <Media blob={blob} label="生成的视频" />
    <ActionButton icon={<Download size={16} aria-hidden />} onClick={() => downloadBlob(blob, task.filename)}>下载视频</ActionButton>
  </>;
}

/** 使用当前会话生成视频并查看历史。jobId 指定首次展示的任务，加载失败时提供重试。 */
export function VideoPage({ apiBase, accessToken, ready, jobId, onOpenSettings }: Props) {
  const api = useMemo(() => createVideoApi(apiBase, accessToken), [apiBase, accessToken]);
  const [options, setOptions] = useState<Options>();
  const [optionsError, setOptionsError] = useState("");
  const [reload, setReload] = useState(0);
  const [history, setHistory] = useState<VideoTask[]>();
  const [historyError, setHistoryError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState(jobId);
  const [profile, setProfile] = useState("");
  const [choice, setChoice] = useState<VideoVariant>();
  const [prompt, setPrompt] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef(new Map<string, string>());
  const models = options?.models.filter(item => item.variants.length);
  const model = models?.find(item => item.profile_id === (profile || options?.default_profile_id)) ?? models?.[0];
  const variant = choice ?? model?.variants[0];
  const upload = variant && variant.mode !== "text" ? uploads[variant.mode] : null;
  const current = selected ? history?.find(item => item.id === selected) : history?.[0];
  const valid = !!prompt.trim() && (!upload || !!file);

  useEffect(() => setSelected(jobId), [jobId]);
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    setOptionsError("");
    api.options(controller.signal).then(setOptions).catch(reason => {
      if (!controller.signal.aborted) setOptionsError(reason.message);
    });
    return () => controller.abort();
  }, [api, ready, reload]);

  useEffect(() => {
    if (!ready || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    // 上一次请求结束后再安排轮询，提交或离开页面时丢弃旧结果。
    const load = () => api.history(signal).then(({ items }) => {
      if (signal.aborted) return;
      setHistory(items);
      setHistoryError("");
      if (items.some(active)) timer = window.setTimeout(load, 3000);
    }).catch(reason => {
      if (!signal.aborted) setHistoryError(reason.message);
    });
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, ready, refresh, busy, jobId]);

  function resetInput() {
    pending.current.delete("generate");
    setError("");
  }

  function attach(files: FileList) {
    if (!upload || !files.length || busy) return;
    resetInput();
    const source = files[0];
    if (files.length !== 1 || !upload.types.includes(source.type) || !source.size || source.size > upload.limit * 1024 ** 2) {
      setFile(null);
      setError(`请选择一个非空的 ${upload.hint} 文件，大小不超过 ${upload.limit} MB。`);
      return;
    }
    setFile(source);
  }

  async function submit(action: "generate" | "retry" | "cancel") {
    if (busy) return;
    setBusy(action);
    setError("");
    try {
      if (action === "cancel" && current) {
        await api.cancel(current.id);
        return;
      }
      // 请求超时后，重复提交相同内容时沿用原键，避免供应商重复计费。
      const key = action === "generate" ? action : `retry:${current?.id}`;
      const idempotency = pending.current.get(key) ?? crypto.randomUUID();
      pending.current.set(key, idempotency);
      const task = action === "retry" && current ? await api.retry(current.id, idempotency)
        : await api.generate(variant!, model!.profile_id, prompt.trim(), file, idempotency);
      pending.current.delete(key);
      setHistory(items => [task, ...(items ?? []).filter(item => item.id !== task.id)]);
      setSelected(task.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "操作失败，请重试。");
    } finally {
      setBusy("");
    }
  }

  // 每一级只展示上游参数允许的值，切换后始终选中完整且可提交的组合。
  function parameter(field: keyof VideoVariant, label: string, variants: VideoVariant[]) {
    const values = [...new Set(variants.map(item => item[field]))];
    return <label>{label}<select value={variant?.[field]} onChange={event => {
      resetInput();
      if (field === "mode") setFile(null);
      setChoice(variants.find(item => String(item[field]) === event.target.value));
    }}>
      {values.map(value => <option key={value} value={value}>{field === "mode" ? modes[value as VideoVariant["mode"]]
        : field === "duration" ? durationText(Number(value)) : ratioText(String(value), variants[0].mode)}</option>)}
    </select></label>;
  }
  const durations = model?.variants.filter(item => item.mode === variant?.mode) ?? [];
  const ratios = durations.filter(item => item.duration === variant?.duration);
  return <section className="video-studio" aria-label="视频">
    <div className="video-layout">
      <form onSubmit={event => { event.preventDefault(); if (valid && model && variant) void submit("generate"); }}
        onDragOver={event => event.preventDefault()}
        onDrop={event => { event.preventDefault(); attach(event.dataTransfer.files); }}
        onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); attach(event.clipboardData.files); } }}>
        <header><h1>视频</h1><ActionButton variant="ghost" onClick={onOpenSettings}>打开设置</ActionButton></header>
        {optionsError ? <div role="alert">{optionsError} <ActionButton onClick={() => setReload(n => n + 1)}>重新加载模型</ActionButton></div>
          : !options ? <p role="status">正在加载模型…</p>
          : !model || !variant ? <p>尚未配置可用的视频模型。</p>
          : <fieldset disabled={!!busy}>
            <label>视频模型<select value={model.profile_id} onChange={event => {
              resetInput(); setProfile(event.target.value); setChoice(undefined); setFile(null);
            }}>{models?.map(item => <option key={item.profile_id} value={item.profile_id}>{item.model_name} · {item.provider}</option>)}</select></label>
            {model.model_name.startsWith("sora-") && <p role="status">OpenAI 已停用 Sora 视频接口。请选择其他可用模型。</p>}
            {parameter("mode", "生成方式", model.variants)}
            {upload && <div className="video-upload">
              <input hidden type="file" aria-label={upload.label} ref={picker} accept={upload.types.join(",")} onChange={event => {
                if (event.target.files) attach(event.target.files);
                event.target.value = "";
              }} />
              {file && <><Media blob={file} label={upload.label} /><span>{file.name}</span></>}
              <div><ActionButton icon={<Upload size={16} aria-hidden />} onClick={() => picker.current?.click()}>{file ? "更换" : "上传"}{upload.label}</ActionButton>
                {file && <ActionButton variant="ghost" onClick={() => { resetInput(); setFile(null); }}>移除</ActionButton>}</div>
              <small>可拖放或粘贴 · {upload.hint} · 最大 {upload.limit} MB</small>
              {variant.mode === "video" && model.model_name === "klingO3_pro" && <small>视频最长 10 秒，宽和高均为 720–3840 像素。</small>}
            </div>}
            <label>视频描述<textarea required maxLength={2000} rows={5} value={prompt} placeholder="描述主体、动作、环境和镜头变化…" onChange={event => {
              resetInput(); setPrompt(event.target.value);
            }} /></label>
            <div className="video-params">
              {parameter("duration", "时长", durations)}
              {parameter("ratio", "画幅", ratios)}
              {parameter("resolution", "分辨率", ratios.filter(item => item.ratio === variant.ratio))}
            </div>
            <ActionButton type="submit" variant="primary" disabled={!valid || !!busy}>{busy === "generate" ? "正在提交…" : "生成视频"}</ActionButton>
          </fieldset>}
        {error && <p role="alert">{error}</p>}
      </form>
      <div className="video-output">
        <div className="video-stage" aria-label="视频预览" role="region">
          {!current && <><Clapperboard size={36} aria-hidden /><span>{historyError ? "暂时无法加载记录" : !history ? "正在加载记录…" : selected ? "找不到关联的视频任务。" : "生成的视频将在这里预览"}</span></>}
          {current && <>
            {current.artifact_id && <VideoResult key={`${current.artifact_id}:${current.version}`} api={api} task={current} />}
            <strong role="status">{statuses[current.status]}</strong>
            <small>{current.model_name} · {durationText(current.duration)} · {ratioText(current.ratio, current.mode)} · {current.resolution}</small>
            <p>{current.prompt}</p>
            {active(current) && <><progress aria-label="视频生成进度" />
              <ActionButton disabled={!!busy} onClick={() => void submit("cancel")}>停止跟踪</ActionButton>
              <small>停止跟踪后，供应商可能仍会生成视频并计费。</small></>}
            {current.error && <p role="alert">{current.error}</p>}
            {current.status === "interrupted" && !current.retryable && <p>提交结果未知，请先在供应商处核实，避免重复计费。</p>}
            {current.retryable && <ActionButton disabled={!!busy} onClick={() => void submit("retry")}>重试生成</ActionButton>}
          </>}
        </div>
        <header><h2>生成记录</h2><ActionButton variant="ghost" icon={<RefreshCw size={15} aria-hidden />} onClick={() => setRefresh(n => n + 1)}>刷新</ActionButton></header>
        {historyError && <p role="alert">{historyError}</p>}
        {history?.map(item => <button type="button" className="video-record" key={item.id} aria-pressed={current?.id === item.id} onClick={() => setSelected(item.id)}>
          <span>{item.prompt}</span><small>{statuses[item.status]}</small>
          <small>{item.model_name} · {modes[item.mode]} · <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString()}</time></small>
        </button>)}
      </div>
    </div>
  </section>;
}
