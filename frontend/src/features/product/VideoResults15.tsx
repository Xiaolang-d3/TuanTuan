import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, Copy, EyeOff, Film, Layers, Maximize2, Play, RotateCcw, SquarePen, Star, X } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { downloadBlob } from "../chat/result-files";
import { StudioThumb, useStudioBlob } from "./StudioMedia";
import { peekCachedStudioBlob } from "./studioBlobCache";
import { useWorkVideo } from "./useWorkVideo";
import { VIDEO_MODE_TEXT, VIDEO_MOTION_TEXT, taskModelLabel, videoFailureMessage, videoTaskStatus, failureHint, formatCreatedAt, formatTimecode, omniSummary, type VideoStudioApi, type VideoTask } from "./videoStudioApi";
import "./VideoResults15.css";

type Props = {
  accountKey: string;
  api: VideoStudioApi;
  tasks: readonly VideoTask[];
  versionIds: readonly string[];
  comparisonIds?: readonly string[];
  historyOpen: boolean;
  onCloseHistory: () => void;
  onOpenStudio: () => void;
  draft: { title: string; summary: string } | null;
  onEditDraft: () => void;
  onReuse: (task: VideoTask, after?: () => void) => void;
  onContinue: (task: VideoTask, after?: () => void) => void;
  onArchive?: (id: string) => void;
  onOpenWorks?: () => void;
  onProfessional: (task: VideoTask) => void;
  onCancel: (task: VideoTask) => void;
  onRetry: (task: VideoTask) => void;
  /** 名称或收藏保存到服务端后，通知父级更新任务快照。 */
  onTaskChange: (task: VideoTask) => void;
};

type Library = {
  works: Record<string, { hidden?: boolean }>;
  selection?: { latest: string; active: string; pair: string[] };
};
type Popup = { kind: "rename" | "detail"; task: VideoTask; autoPlay?: boolean } | { kind: "diff" | "review"; pair: VideoTask[] };

// 名称和收藏已改存服务端。这里只保留本机隐藏和版本选择，读取时丢弃旧字段，避免写回过期名称。
function readLibrary(key: string): { library: Library; error: string } {
  try {
    const data: Library = JSON.parse(localStorage.getItem(key) ?? '{"works":{}}');
    if (data.selection && !Array.isArray(data.selection.pair)) throw new Error();
    const works = Object.fromEntries(Object.entries(data.works).filter(([, meta]) => meta.hidden === true).map(([id]) => [id, { hidden: true }]));
    return { library: { works, selection: data.selection }, error: "" };
  } catch {
    return { library: { works: {} }, error: "无法读取本机作品设置" };
  }
}

function summary(task: VideoTask) {
  const media = task.omniMedia ? `${omniSummary(task.omniMedia)} · ` : "";
  return `${media}${taskModelLabel(task)} · ${task.aspectRatio} · ${task.durationSec} 秒 · ${task.resolution}`;
}

// 文本类字段在差异表里逐字标出不同之处，其余字段只比较是否相同。
const TEXT_FIELDS = ["反向提示词", "画面描述"];

function fields(task: VideoTask) {
  return {
    模式: task.omniMedia ? omniSummary(task.omniMedia) : VIDEO_MODE_TEXT[task.mode], 模型: taskModelLabel(task), 画幅: task.aspectRatio,
    时长: `${task.durationSec} 秒`, 运动强度: task.motionLevel ? VIDEO_MOTION_TEXT[task.motionLevel] : "默认",
    分辨率: task.resolution, 声音: task.withAudio ? "有声" : "静音", 随机种子: task.seed || "随机",
    首帧: task.firstFrame?.label, 尾帧: task.lastFrame?.label, 反向提示词: task.negativePrompt, 画面描述: task.prompt,
  };
}

function compareFields(a: VideoTask, b: VideoTask) {
  const left = fields(a), right = fields(b);
  return (Object.keys(left) as (keyof typeof left)[]).filter(key => left[key] || right[key]).map(key => {
    const changed = left[key] !== right[key]
      || (key === "首帧" && a.firstFrame?.id !== b.firstFrame?.id)
      || (key === "尾帧" && a.lastFrame?.id !== b.lastFrame?.id);
    return { key, changed, values: [left[key] || "无", right[key] || "无"] };
  });
}

// 只标记公共前后缀之间的文本，按 Unicode 码点切分以保留代理对。
function markedText(text: string, peer: string) {
  const a = Array.from(text), b = Array.from(peer);
  let start = 0, end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a.at(-end - 1) === b.at(-end - 1)) end++;
  return <>{a.slice(0, start).join("")}<mark>{a.slice(start, a.length - end).join("")}</mark>{a.slice(a.length - end).join("")}</>;
}

function Poster({ id, api, scope }: Pick<Props, "api"> & { id: string; scope: string }) {
  const image = useStudioBlob(id, api.thumbnail, scope);
  if (image.error) return <small>封面不可用，点击播放视频</small>;
  if (!image.file) return <small>正在读取封面…</small>;
  return <img src={image.file.url} alt="" onError={image.invalid} />;
}

function Playback({ task, api, scope, autoPlay }: Pick<Props, "api"> & { task: VideoTask; scope: string; autoPlay?: boolean }) {
  const stream = api.videoStream;
  // 边下边播：经 Service Worker 转发 Range 请求，不再等整段 MP4 下载完成；不支持时回退为整文件加载。
  const media = useWorkVideo(stream.path(task.id), stream.load, stream.apiBase, stream.accessToken);
  const [invalid, setInvalid] = useState(false);
  const [download, setDownload] = useState<"" | "busy" | "failed">("");
  if (media.error) return <div role="alert">视频加载失败 <button onClick={media.retry}>重新加载</button></div>;
  if (!media.src) return <p role="status">正在加载视频…</p>;
  return <>
    {invalid ? <p role="alert">浏览器无法播放，请下载后查看</p>
      : <video controls playsInline preload="metadata" autoPlay={autoPlay} src={media.src} poster={peekCachedStudioBlob(scope, task.id)?.url}
        aria-label={task.prompt} onError={media.onError ?? (() => setInvalid(true))} />}
    <button className="primary" disabled={download === "busy"} onClick={async () => {
      setDownload("busy");
      try {
        // 流式播放时没有完整文件，下载时才读取。
        downloadBlob(media.file?.blob ?? await api.videoFile(task.id), `${task.id}.mp4`);
        setDownload("");
      } catch {
        setDownload("failed");
      }
    }}>{download === "busy" ? "正在下载…" : "下载 MP4"}</button>
    {download === "failed" && <small role="alert">下载失败，请重试</small>}
  </>;
}

function SyncReview({ api, picks, versionLabel }: Pick<Props, "api"> & {
  picks: VideoTask[];
  versionLabel: (task: VideoTask) => string;
}) {
  const stream = api.videoStream;
  // 两路都按 Range 边下边播，拖动和逐帧定位只读取需要的片段。
  const left = useWorkVideo(stream.path(picks[0].id), stream.load, stream.apiBase, stream.accessToken);
  const right = useWorkVideo(stream.path(picks[1].id), stream.load, stream.apiBase, stream.accessToken);
  const wall = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [error, setError] = useState("");
  const [duration, setDuration] = useState(Math.min(...picks.map(task => task.durationSec)));
  const [ready, setReady] = useState(false);
  const videos = () => Array.from(wall.current!.querySelectorAll("video"));

  function seek(next: number) {
    setPlaying(false);
    const position = Math.min(duration, Math.max(0, next));
    for (const video of videos()) {
      video.pause();
      video.currentTime = position;
    }
    setTime(position);
  }

  function toggle() {
    const pair = videos();
    if (playing) return seek(pair[0].currentTime);
    if (time >= duration) seek(0);
    setError("");
    setPlaying(true);
    void Promise.all(pair.map(video => video.play())).catch(reason => {
      if (reason.name === "AbortError") return;
      pair.forEach(video => video.pause());
      setPlaying(false);
      setError("同步播放失败，请重试");
    });
  }

  if (left.error || right.error) return <p role="alert">视频加载失败 <button onClick={() => {
    if (left.error) left.retry();
    if (right.error) right.retry();
  }}>重新加载</button></p>;
  if (!left.src || !right.src) return <p role="status">正在加载对比视频…</p>;
  return <div className="sync15" ref={wall}>
    <div>{[left, right].map((media, index) => <section key={picks[index].id}>
      <b>{versionLabel(picks[index])}</b>
      <video muted playsInline preload="auto" src={media.src} aria-label={versionLabel(picks[index])}
        onLoadedMetadata={event => {
          const seconds = event.currentTarget.duration;
          if (seconds > 0) setDuration(old => Math.min(old, seconds));
          event.currentTarget.dataset.loaded = "true";
          setReady(videos().every(video => video.dataset.loaded));
        }}
        onError={() => {
          seek(0);
          setReady(false);
          // 流式地址失效时先回退为整文件加载，整文件也无法解码才提示。
          if (media.onError) return media.onError();
          setError("视频无法解码");
        }}
        onEnded={() => seek(duration)} onTimeUpdate={event => {
          if (index || !playing) return;
          const now = event.currentTarget.currentTime;
          if (now >= duration) return seek(duration);
          setTime(now);
          const peer = videos()[1];
          if (!peer.seeking && Math.abs(peer.currentTime - now) > 0.08) peer.currentTime = now;
        }} />
    </section>)}</div>
    <input type="range" aria-label="同步进度" value={time} step={1 / 24} min={0} max={duration} disabled={!ready} onChange={e => seek(+e.target.value)} />
    <div className="row">
      <button disabled={!ready} onClick={toggle}>{playing ? "同步暂停" : "同步播放"}</button>
      <button disabled={!ready || time <= 0} onClick={() => seek(time - 1 / 24)}>上一帧</button>
      <button disabled={!ready || time >= duration} onClick={() => seek(time + 1 / 24)}>下一帧</button>
      <small>{time.toFixed(3)} 秒 · 按 24 fps 采样</small>
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}

/** 按账号隔离本机隐藏记录，使用父级提供的任务快照展示本次创作的版本和生成记录。 */
export function VideoResults15(props: Props) {
  return <Results key={props.accountKey} {...props} />;
}

function Results(props: Props) {
  const { accountKey, tasks, api, versionIds, historyOpen, draft, onOpenWorks } = props;
  const storageKey = `tuantuan.video.a15.works.${accountKey}`;
  const [{ library, error }, setState] = useState(() => readLibrary(storageKey));
  const [popup, setPopup] = useState<Popup | null>(null);
  const [filter, setFilter] = useState("全部");
  const [query, setQuery] = useState("");
  const [deleted, setDeleted] = useState("");
  const portal = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const listPosition = useRef(0);
  const scope = `video15.poster.${accountKey}`;
  const modal = useRef<HTMLDivElement>(null);
  const returnId = useRef("");
  const [archived, setArchived] = useState<string[]>([]);
  const [saving, setSaving] = useState("");
  const [archiveError, setArchiveError] = useState("");
  const [workError, setWorkError] = useState("");
  const [renameError, setRenameError] = useState("");
  const [extra, setExtra] = useState<VideoTask[]>([]);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<"loading" | "more" | "end" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const isDraft = filter === "草稿";
  const keyword = query.trim();
  const matches = (text: string) => text.toLowerCase().includes(keyword.toLowerCase());
  useEffect(() => {
    if (!historyOpen || isDraft) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      try {
        // 服务端按描述、模型和作品名称检索，收藏也在服务端筛选。
        const result = await api.history({ offset, limit: 24, q: keyword || undefined, starred: filter === "已收藏" || undefined, signal });
        if (signal.aborted) return;
        if (!result.serviceReady) throw new Error();
        setExtra(prev => [...prev, ...result.items]);
        setPage(result.has_more ? "more" : "end");
      } catch {
        if (!signal.aborted) setPage("error");
      }
    }, keyword ? 200 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [api, historyOpen, filter, keyword, offset, attempt]);

  function resetPage() {
    listPosition.current = 0;
    setPage("loading");
    setOffset(0);
    setExtra([]);
    setAttempt(value => value + 1);
  }

  const merged = new Map(tasks.map(task => [task.id, task]));
  for (const task of extra) if (!merged.has(task.id)) merged.set(task.id, task);
  const records = Array.from(merged.values()).filter(task => !library.works[task.id]?.hidden);
  const byId = new Map(records.map(task => [task.id, task]));
  const current = versionIds.map(id => byId.get(id) ?? tasks.find(task => task.id === id && (task.status === "running" || task.status === "queued"))).filter((task): task is VideoTask => Boolean(task));
  const versions = current.filter(task => task.status === "done");
  const pending = current.filter(task => task.status === "queued" || task.status === "running");
  const latest = versions.at(-1)?.id ?? "";
  const selection = library.selection?.latest === latest ? library.selection : undefined;
  const active = versions.find(task => task.id === selection?.active)?.id ?? latest;
  // 使用任务 ID 关联两列，隐藏作品后只暂停受影响的对比，撤销时恢复原位置。
  const pair = selection?.pair ?? props.comparisonIds ?? [];
  const compare = pair.length === 2 && pair.includes(active) && pair.every(id => versions.some(task => task.id === id));
  const picks = compare ? pair.map(id => byId.get(id)!) : versions.filter(task => task.id === active);
  // 审片期间其他版本可能完成，弹窗始终使用打开时选中的两版。
  const compared = popup?.kind === "diff" ? popup.pair : picks;
  const rows = compared.length === 2 ? compareFields(compared[0], compared[1]) : [];
  const changes = rows.filter(row => row.changed);
  const detail = popup?.kind === "detail" ? byId.get(popup.task.id) : null;
  const rename = popup?.kind === "rename" ? popup.task : null;
  const drawer = historyOpen && !popup;
  const versionLabel = (task: VideoTask) => `V${versionIds.indexOf(task.id) + 1}`;
  useLayoutEffect(() => {
    const node = modal.current;
    if (!node) return;
    node.scrollTop = drawer ? listPosition.current : 0;
    if (drawer && returnId.current) {
      const trigger = Array.from(node.querySelectorAll<HTMLButtonElement>("[data-task]")).find(item => item.dataset.task === returnId.current);
      (trigger ?? search.current)?.focus({ preventScroll: true });
      returnId.current = "";
    }
    if (popup?.kind === "detail") node.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
  }, [drawer, popup]);

  function save(next: Library) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setState({ library: next, error: "" });
    } catch {
      setState({ library: next, error: "本机作品设置保存失败" });
    }
  }

  function hide(id: string, hidden: boolean) {
    save({ ...library, works: { ...library.works, [id]: { hidden } } });
  }

  function openRename(task: VideoTask) {
    setRenameError("");
    setWorkError("");
    setPopup({ kind: "rename", task });
  }

  // 名称和收藏写入「我的作品」的作品状态，成功后同步父级任务和抽屉里已加载的分页。
  async function saveWork(task: VideoTask, patch: { title?: string; starred?: boolean }) {
    setWorkError("");
    try {
      await api.updateWork(task.id, patch);
    } catch (reason) {
      setWorkError(`未能保存：${videoFailureMessage(reason)}`);
      return false;
    }
    const next = { ...task, ...patch };
    setExtra(prev => prev.map(item => item.id === task.id ? next : item));
    props.onTaskChange(next);
    return true;
  }

  function choose(id: string, side?: number) {
    const next = Array.from(pair);
    if (compare && side !== undefined) {
      // 选到另一列当前的版本时交换位置，避免同版自比。
      if (next[1 - side] === id) next.reverse();
      next[side] = id;
    }
    if (compare && !next.includes(id)) next[next.indexOf(active)] = id;
    save({ ...library, selection: { latest, active: id, pair: compare ? next : [] } });
  }

  function toggleCompare() {
    const index = Math.max(0, versions.findIndex(task => task.id === active) - 1);
    const ids = compare ? [] : versions.slice(index, index + 2).map(task => task.id);
    save({ ...library, selection: { latest, active, pair: ids } });
  }

  function closeHistory() {
    resetPage();
    returnId.current = "";
    setQuery("");
    setFilter("全部");
    setDeleted("");
    props.onCloseHistory();
  }

  function finishAction() {
    setPopup(null);
    if (historyOpen) closeHistory();
  }

  function act(action: () => void) {
    finishAction();
    action();
  }

  function star(task: VideoTask, label: string) {
    // 只有已完成的视频会进入「我的作品」，其余任务不能收藏。
    if (task.status !== "done") return null;
    const starred = Boolean(task.starred);
    const title = `${starred ? "取消收藏" : "收藏"} ${label}`;
    return <button className={`icon15${starred ? " pop15" : ""}`} aria-label={title} title={title} aria-pressed={starred}
      onClick={() => {
        void saveWork(task, { starred: !starred });
        if (drawer && filter === "已收藏") search.current?.focus();
      }}><Star size={18} /></button>;
  }

  function status(task: VideoTask) {
    const busy = task.status === "queued" || task.status === "running";
    const label = versionIds.includes(task.id) ? versionLabel(task) : "生成记录";
    return <div key={task.id} className="row retry14 task15" id={`video-task-${task.id}`} tabIndex={-1}>
      <div>
        <strong>{label} · {task.prompt.split("\n", 1)[0]}</strong>
        <small>{summary(task)} · <time dateTime={task.createdAt}>{formatCreatedAt(task.createdAt)}</time></small>
        <small role="status">{videoTaskStatus(task)} {busy ? `${task.progress ? `· ${task.progress}% ` : ""}· 已耗时 ${formatTimecode(task.elapsedSec)}` : task.status !== "cancelled" && task.error} {task.status === "failed" && failureHint(task.error)}</small>
        {busy && <small>停止跟踪后，服务商可能继续生成并计费</small>}
        {((task.status === "cancelled" && !task.providerCancelled) || (task.status === "uncertain" && task.canQuery === false)) &&
          <small>请核对服务商记录，避免重复计费 · {task.serviceName} · {task.id}</small>}
      </div>
      {busy && <><progress value={task.progress || undefined} max={100} aria-label="生成进度" />
        <button className="bare" onClick={() => props.onCancel(task)}><X />停止跟踪</button></>}
      {task.status === "uncertain" && task.canQuery !== false && <button onClick={() => props.onRetry(task)}>查询任务状态</button>}
      {task.status === "failed" && <button onClick={() => props.onReuse(task, finishAction)}><Copy />复用参数</button>}
    </div>;
  }


  const filtered = records.filter(task => (filter !== "已收藏" || task.starred)
    && matches(`${task.title || ""} ${task.prompt}`));
  const empty = query.trim() ? "没有匹配的记录" : isDraft ? "还没有草稿，输入描述后会自动保存"
    : filter === "已收藏" ? "还没有收藏，点击视频上的星标即可收藏" : "还没有生成记录";
  const title = drawer ? "生成记录" : rename ? "重命名作品" : detail ? detail.title || "视频详情" : "版本对比";
  const alert = workError || error;
  return <>
    <div ref={portal} className="resultsPortal15" />
    {alert && !historyOpen && !popup && <small role="alert">{alert}</small>}
    {!!current.length && <div id="output" className={`result arrived${versions.length > 1 ? " multi" : ""}${versions.length ? "" : " loading"}`}>
      <div className="spread">
        <h2>本次创作 {!!versions.length && <small role="status">已完成 {versions.length} 版</small>}</h2>
        {versions.length > 1 && <div className="row switches">
          {compare && <button className="bare" onClick={() => setPopup({ kind: "diff", pair: picks })}>查看差异</button>}
          <button className={compare ? "selected" : ""} onClick={toggleCompare}><Layers />{compare ? "单版查看" : "并排对比"}</button>
        </div>}
      </div>
      {compare && <button className="reviewEntry15" onClick={() => setPopup({ kind: "review", pair: picks })}>同步审片</button>}
      {current.filter(task => task.status !== "done").map(status)}
      {!versions.length && !!pending.length && <div className={`pair${pending.length === 1 ? " one" : ""}`}>
        {pending.map(task => <section key={task.id}><div className="still waiting"><div className="ghost" style={{ aspectRatio: task.aspectRatio.replace(":", "/") }}>{task.firstFrame ? <img src={task.firstFrame.url} alt="" /> : <Film />}</div></div><div className="waitLine" /></section>)}
      </div>}
      {versions.length > 1 && <div className="row versions">{versions.map(task => {
        const selected = task.id === active;
        const label = versionLabel(task);
        return <button key={task.id} id={picks.some(item => item.id === task.id) ? undefined : `video-task-${task.id}`} aria-label={label} aria-pressed={selected} title={`${label} · ${task.title || summary(task)}`}
          className={`${selected ? "selected" : compare && pair.includes(task.id) ? "peer" : ""}${task.starred ? " starred15" : ""}`}
          onClick={() => choose(task.id)}>
          <StudioThumb id={task.id} load={api.thumbnail} cacheScope={scope} showPlaceholderText={false} /><b>{label}</b>
        </button>;
      })}</div>}
      {!!picks.length && <div className={`pair${compare ? "" : " one"}`}>{picks.map((task, side) => {
        const name = task.title;
        const label = versionLabel(task);
        const info = changes.length ? changes.map(row => [...TEXT_FIELDS, "首帧", "尾帧"].includes(row.key) ? `${row.key}不同` : row.values[side]).join(" · ") : summary(task);
        return <section key={side} data-selected={task.id === active}>
          <div className="spread">
            {compare ? <label className="versionChoice"><select aria-label={`${side ? "右" : "左"}侧版本`} value={task.id} onChange={e => choose(e.target.value, side)}>
              {versions.map(item => <option key={item.id} value={item.id}>{versionLabel(item)}</option>)}
            </select></label> : <b>{label}</b>}
            {compare && task.id === active && <span className="now14">当前</span>}
            <small className={changes.length ? "diff" : ""} title={info}>{info}</small>
          </div>
          <small className="caption15">{task.prompt.split("\n", 1)[0]} · {formatCreatedAt(task.createdAt)} · {videoTaskStatus(task)}</small>
          <div className="screen15">
            <button className="still" id={`video-task-${task.id}`} aria-label={`放大预览 ${label}`} title="播放视频" onClick={() => setPopup({ kind: "detail", task, autoPlay: true })}>
              <Play className="play15" aria-hidden="true" fill="currentColor" />
              <Poster id={task.id} api={api} scope={scope} /><span>{task.aspectRatio} · {task.durationSec} 秒</span>
            </button>
            <div className="frameTools15">
              <button className={name ? "name15 named" : "name15"} title={name || "重命名"} aria-label={`重命名 ${label}`} onClick={() => openRename(task)}><span>{name || "命名"}</span><SquarePen /></button>
              {star(task, label)}
            </div>
          </div>
          <div className="row">
            <button onClick={() => setPopup({ kind: "detail", task })}><Maximize2 />详情</button>
            <button onClick={() => props.onReuse(task)}><Copy />复用参数</button>
            <button onClick={() => props.onContinue(task)}><Film />续拍</button>
          </div>
        </section>;
      })}</div>}
    </div>}
    {(historyOpen || popup) && <Dialog open onOpenChange={open => {
      if (!open) popup ? setPopup(null) : closeHistory();
    }}>
      <DialogContent id="modal" container={portal} className={drawer ? "side" : ""} backdropClassName="resultShade15"
        onScroll={e => { if (drawer) listPosition.current = e.currentTarget.scrollTop; }}
        ref={modal}>
        <div className="spread"><DialogTitle>{title}</DialogTitle><DialogClose className="bare" aria-label="关闭"><X /></DialogClose></div>
        {drawer && <>
          <div className="filters15">
            <input id="query15" type="search" ref={search} aria-label="搜索名称或描述" placeholder="搜索名称或描述" value={query} maxLength={4000} onChange={e => { setQuery(e.target.value); resetPage(); }} />
            <div className="row">{["全部", "已收藏", "草稿"].map(key => <button key={key} className="bare" aria-pressed={filter === key} onClick={() => { setFilter(key); resetPage(); }}>{key}</button>)}</div>
          </div>
          {alert && <small role="alert">{alert}</small>}
          <div id="undo15" role="status">{deleted && <>已在当前浏览器隐藏<button className="bare" autoFocus onClick={() => {
            hide(deleted, false);
            setDeleted("");
            search.current?.focus();
          }}><RotateCcw />撤销</button></>}</div>
          <div id="library15">
            {isDraft && draft && matches(draft.title) ? <button className="open15 draft15" onClick={() => act(props.onEditDraft)}>
              <strong>{draft.title}</strong><small>{draft.summary}</small><span>继续编辑 <ArrowUpRight /></span>
            </button> : !isDraft && filtered.length ? <>
              <h3>{filter === "已收藏" ? "已收藏" : "全部记录"}</h3>
              <div className="grid15">{filtered.map((task, i) => {
                const name = task.title || task.prompt;
                const currentVersion = versionIds.includes(task.id);
                const label = currentVersion ? versionLabel(task) : `第 ${i + 1} 条`;
                return <article key={task.id}>
                  <button className="open15" data-task={task.id} aria-current={task.id === active} title={name} onClick={() => {
                    returnId.current = task.id;
                    if (task.status === "done" && currentVersion) choose(task.id);
                    setPopup({ kind: "detail", task });
                  }}>
                    {task.status === "done" ? <StudioThumb id={task.id} load={api.thumbnail} cacheScope={scope} />
                      : <span className="state15">{videoTaskStatus(task)}</span>}
                    {currentVersion && <b>{label}</b>}
                    <strong>{name}</strong><small>{summary(task)}</small>
                    <small>{formatCreatedAt(task.createdAt)}{task.archived || archived.includes(task.id) ? " · 已归档" : ""}</small>
                  </button>
                  {star(task, label)}
                  <div className="bar15">
                    {task.status !== "uncertain" && <button aria-label={`复用参数 ${label}`} title="复用参数"
                      onClick={() => props.onReuse(task, finishAction)}><Copy /></button>}
                    {task.status === "done" && <button aria-label={`重命名 ${label}`} title="重命名" onClick={() => openRename(task)}><SquarePen /></button>}
                    <button aria-label={`隐藏 ${label}`} title="仅在当前浏览器隐藏，不删除视频" disabled={task.status === "queued" || task.status === "running"} onClick={() => {
                      hide(task.id, true);
                      setDeleted(task.id);
                    }}><EyeOff /></button>
                  </div>
                </article>;
              })}</div>
            </> : (isDraft || page === "end") && <p className="empty15" role="status">{empty}</p>}
            {!isDraft && page === "loading" && <p role="status">正在加载生成记录…</p>}
            {!isDraft && page === "error" && <p role="alert">生成记录未加载完整<button onClick={() => { setPage("loading"); setAttempt(n => n + 1); }}>重新加载</button></p>}
            {!isDraft && page === "more" && <button className="studioEntry15" onClick={() => { setPage("loading"); setOffset(n => n + 24); }}>加载更多</button>}
          </div>
          <button className="studioEntry15" onClick={() => act(props.onOpenStudio)}>进入审片<ArrowUpRight /></button>
          <p className="note15">名称和收藏与「我的作品」同步；隐藏只在当前浏览器生效，不删除视频</p>
        </>}
        {rename && <form id="rename15" onSubmit={async e => {
          e.preventDefault();
          const title = String(new FormData(e.currentTarget).get("name")).trim();
          // 与「我的作品」一致，名称不能为空。
          if (!title) return setRenameError("名称不能为空");
          if (title === rename.title) return setPopup(null);
          setRenameError("");
          if (await saveWork(rename, { title })) setPopup(null);
        }}>
          <label htmlFor="name15">作品名称</label>
          <input id="name15" name="name" maxLength={36} autoFocus autoComplete="off" defaultValue={rename.title} onFocus={e => e.target.select()}
            placeholder={rename.prompt.slice(0, 36)} aria-describedby="rename15-error" onChange={() => setRenameError("")} />
          <small id="rename15-error" role="alert">{renameError || workError}</small>
          <div className="row"><button type="button" onClick={() => setPopup(null)}>取消</button><button className="primary" type="submit">保存</button></div>
        </form>}
        {detail && <div className="detail15">
          {detail.status === "done" ? <div className="row delivery15">
            <Playback task={detail} api={api} scope={scope} autoPlay={popup?.kind === "detail" && popup.autoPlay} />
            {detail.archived || archived.includes(detail.id) ? (onOpenWorks
              ? <button onClick={() => act(onOpenWorks)}>查看作品</button> : <small>已归档到我的作品</small>)
              : <button disabled={!!saving} onClick={async () => {
                setSaving(detail.id);
                setArchiveError("");
                try {
                  await api.archive(detail.id);
                  setArchived(ids => [...ids, detail.id]);
                  props.onArchive?.(detail.id);
                } catch {
                  setArchiveError(detail.id);
                } finally {
                  setSaving("");
                }
              }}>{saving === detail.id ? "正在归档…" : "归档到我的作品"}</button>}
            {archiveError === detail.id && <small role="alert">归档失败，请重试</small>}
          </div> : status(detail)}
          <p>{detail.prompt}</p>
          <small>{Object.values(fields(detail)).slice(0, 7).join(" · ")}</small>
          <div className="row">
            {detail.status !== "failed" && detail.status !== "uncertain" && <button onClick={() => props.onReuse(detail, finishAction)}><Copy />复用参数</button>}
            {detail.status === "done" && <button onClick={() => props.onContinue(detail, finishAction)}><Film />续拍</button>}
            <button className="bare" onClick={() => act(() => props.onProfessional(detail))}>在审片页查看<ArrowUpRight /></button>
          </div>
        </div>}
        {popup?.kind === "review" && <SyncReview api={api} picks={popup.pair} versionLabel={versionLabel} />}
        {popup?.kind === "diff" && <div className="comparison14">
          <p>{changes.length ? `有 ${changes.length} 项不同，已标出差异` : "已记录参数一致"}{compared.some(task => task.omniMedia) && "，混合素材仅能比较数量"}</p>
          <table><thead><tr><th>项目</th>{compared.map(task => <th scope="col" key={task.id}>{versionLabel(task)}{task.id === active && " · 当前"}</th>)}</tr></thead>
            <tbody>{rows.map(({ key, changed, values }) => <tr key={key} className={`texts${changed ? " changed" : ""}`}>
              <th scope="row">{key}</th>
              {values.map((value, index) => <td key={index}>{changed && TEXT_FIELDS.includes(key) ? markedText(value, values[1 - index]) : value}</td>)}
            </tr>)}</tbody>
          </table>
        </div>}
      </DialogContent>
    </Dialog>}
  </>;
}
