import { useEffect, useRef, useState } from "react";
import {
  Bookmark, Camera, ChevronLeft, ChevronRight, Clapperboard, Columns2, Download, Expand,
  History, LayoutGrid, PanelLeftOpen, RotateCcw, Scissors, Sparkles, X,
} from "lucide-react";
import { readStorageItem, writeStorageItem } from "../../storage";
import { downloadBlob } from "../chat/result-files";
import { useStudioBlob } from "./StudioMedia";
import { VideoStagePlayer, type StageTransport } from "./VideoStagePlayer";
import { FramePicker, VideoReview } from "./VideoReview";
import { formatTimecode, VIDEO_STATUS_TEXT, type VideoFrameRef, type VideoStudioApi, type VideoTask } from "./videoStudioApi";

type Props = {
  api: VideoStudioApi;
  tasks: VideoTask[];
  selected: VideoTask;
  cinema: boolean;
  storageKey: string;
  suspended: boolean;
  canEnd: boolean;
  collapsed: boolean;
  onSelect: (id: string) => void;
  onHistory: () => void;
  onEditor: () => void;
  onDetail: (task: VideoTask) => void;
  onReuse: (task: VideoTask) => void;
  onFrame: (frame: VideoFrameRef, last: boolean) => void;
  onExtend: (task: VideoTask, url: string) => void;
};

function ClipCover({ task, api }: Pick<Props, "api"> & { task: VideoTask }) {
  const poster = useStudioBlob(task.status === "done" ? task.id : undefined, api.thumbnail);
  if (poster.file) return <img alt="" src={poster.file.url} />;
  if (task.firstFrame) return <img alt="" src={task.firstFrame.url} />;
  return <Clapperboard size={24} />;
}

function FilmStrip({ source }: { source: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    // 仅解码当前镜头的胶片，其他镜头不预取视频文件。
    const probe = document.createElement("video");
    probe.muted = true;
    const ctx = ref.current!.getContext("2d")!;
    let column = 0;
    probe.onloadedmetadata = () => { probe.currentTime = 0.01; };
    probe.onseeked = () => {
      ctx.drawImage(probe, column * 144, 0, 144, 108);
      column += 1;
      if (column < 4) probe.currentTime = probe.duration * column / 4;
    };
    probe.src = source;
    return () => {
      probe.onseeked = probe.onloadedmetadata = null;
      probe.removeAttribute("src");
      probe.load();
    };
  }, [source]);
  return <canvas ref={ref} width={576} height={108} />;
}

function family(task: VideoTask, clips: VideoTask[]) {
  const ids = new Set([task.id]);
  // 历史分页可能从续拍链中间开始，只关联本页已知的父子任务。
  for (let count = 0; count !== ids.size;) {
    count = ids.size;
    for (const clip of clips) {
      if (!clip.parentTaskId) continue;
      if (ids.has(clip.id)) ids.add(clip.parentTaskId);
      if (ids.has(clip.parentTaskId)) ids.add(clip.id);
    }
  }
  return clips.filter(item => ids.has(item.id)).sort((x, y) => x.createdAt.localeCompare(y.createdAt));
}

/** 专业创作和影院共用一个播放实例，镜头切换时重置该片段的预览范围。 */
export function VideoScreen({
  api, tasks, selected, cinema, storageKey, suspended, canEnd, collapsed,
  onSelect, onHistory, onEditor, onDetail, onReuse, onFrame, onExtend,
}: Props) {
  const [guide, setGuide] = useState("");
  const [background, setBackground] = useState("环境光");
  const [zoom, setZoom] = useState(1);
  const [focus, setFocus] = useState(false);
  const [panel, setPanel] = useState<"frames" | "compare" | "history" | null>(null);
  const [continuous, setContinuous] = useState(false);
  const [scale, setScale] = useState(19);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(selected.durationSec);
  const [range, setRange] = useState<[number, number]>();
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState("");
  const [audio, setAudio] = useState<boolean>();
  const [favorites, setFavorites] = useState(false);
  const [bookmarks, setBookmarks] = useState(() => new Set(readStorageItem(storageKey + ":stars")?.split("|").filter(Boolean)));
  const [masters, setMasters] = useState(() => new Set(readStorageItem(storageKey + ":main")?.split("|").filter(Boolean)));
  const transport = useRef<StageTransport>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [autoId, setAutoId] = useState("");
  const ready = selected.status === "done";
  const clips = tasks.filter(task => task.status === "done");
  const group = family(selected, clips);
  const mainId = group.find(item => masters.has(item.id))?.id;
  const visible = favorites && !cinema ? tasks.filter(item => bookmarks.has(item.id)) : tasks;
  const total = clips.reduce((sum, item) => sum + item.durationSec, 0);
  const position = tasks.indexOf(selected);
  const title = !ready ? "镜头 " + (position + 1) : selected.prompt.split(/[，。\n,]/)[0].slice(0, 8);
  const video = transport.current?.video();
  const source = ready && loaded === selected.id ? video?.currentSrc : undefined;
  const [start, end] = range ?? [0, duration];

  useEffect(() => {
    setTime(0);
    setDuration(selected.durationSec);
    setAudio(undefined);
    setRange(undefined);
    setPanel(null);
    setError("");
    setZoom(1);
    strip.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected.id]);

  useEffect(() => {
    if (!focus) return;
    function exit(e: KeyboardEvent) {
      if (e.key === "Escape" && !panel) setFocus(false);
    }
    document.addEventListener("keydown", exit);
    return () => document.removeEventListener("keydown", exit);
  }, [focus, panel]);

  function openPicker() {
    if (!video?.videoWidth || !Number.isFinite(video.duration)) return setError("请等待视频载入后再截帧");
    setError("");
    setPanel("frames");
  }

  function choose(id: string, play = false) {
    setAutoId(play ? id : "");
    onSelect(id);
  }

  function editor() {
    setFocus(false);
    onEditor();
  }

  function extend() {
    if (!video?.videoWidth) return setError("视频尚未载入");
    const probe = document.createElement("video");
    probe.muted = true;
    probe.src = video.currentSrc;
    probe.onloadedmetadata = () => { probe.currentTime = Math.max(0, probe.duration - 0.001); };
    probe.onerror = () => setError("尾帧读取失败，请用精准截帧选择画面");
    probe.onseeked = () => {
      if (transport.current?.video() !== video) return;
      const canvas = document.createElement("canvas");
      canvas.width = probe.videoWidth;
      canvas.height = probe.videoHeight;
      canvas.getContext("2d")!.drawImage(probe, 0, 0);
      onExtend(selected, canvas.toDataURL("image/png"));
      editor();
    };
  }

  const actions = <>
    <button onClick={openPicker}><Camera size={15} />精准截帧</button>
    <button aria-label="使用片尾续拍" onClick={extend}><Scissors size={15} />续拍</button>
    <button title="将原参数填回，确认后再提交" onClick={() => { onReuse(selected); editor(); }}><RotateCcw size={14} />再生成</button>
  </>;
  return (
    <div className={"vu-screen" + (focus ? " vu-focus" : "")}>
      <div className="vu-top">
        {collapsed && !cinema && <button aria-label="展开创作参数" onClick={editor}><PanelLeftOpen size={16} /></button>}
        <h2>{title}</h2><small>镜头 {position + 1} / {tasks.length}</small>
        <div className="vu-tools">
          <button onClick={() => setZoom(zoom === 2 ? 1 : zoom + 0.5)}>{zoom === 1 ? "适应" : zoom + "×"}</button>
          <select value={guide} aria-label="构图辅助" onChange={e => setGuide(e.target.value)}>
            <option value="">构图辅助</option><option>九宫格</option><option>安全区</option><option>中心线</option>
          </select>
          <select value={background} aria-label="画布背景" onChange={e => setBackground(e.target.value)}>
            <option>环境光</option><option>纯黑</option><option>中灰</option>
          </select>
        </div>
        <button disabled={!ready} onClick={() => setPanel("compare")}><Columns2 size={15} />版本对比</button>
        <button disabled={!ready} aria-label="版本时间线" onClick={() => setPanel("history")}><History size={15} />V{String(group.indexOf(selected) + 1).padStart(2, "0")}</button>
        <button aria-label="收藏镜头" aria-pressed={bookmarks.has(selected.id)} onClick={() => {
          const next = new Set(bookmarks);
          if (!next.delete(selected.id)) next.add(selected.id);
          setBookmarks(next);
          writeStorageItem(storageKey + ":stars", [...next].join("|"));
        }}><Bookmark size={15} /></button>
      </div>
      <div className="vu-canvas" data-bg={background} style={{ "--zoom": zoom } as React.CSSProperties}>
        {ready ? <VideoStagePlayer
          key={selected.id} task={selected} loadVideo={api.videoFile} loadThumbnail={api.thumbnail}
          hasAudio={audio} onAudioChange={setAudio} transport={transport}
          suspended={suspended || !!panel} autoPlay={autoId === selected.id}
          onProgress={(sec, length) => { setLoaded(selected.id); setTime(sec); setDuration(length); }}
          range={cinema ? range : undefined}
          onAdvance={cinema && continuous && clips.length > 1 ? () => choose(clips[(clips.indexOf(selected) + 1) % clips.length].id, true) : undefined}
          overlay={<>
            {background === "环境光" && <div className="vu-ambient"><ClipCover task={selected} api={api} /></div>}
            <div className="vu-guide" data-guide={guide} />
            <div className="vu-dock">{actions}</div>
          </>}
        /> : <div className="vu-wait">
          <Clapperboard size={32} />
          <b>{VIDEO_STATUS_TEXT[selected.status]}</b>
          {selected.status === "running" && <progress max={100} value={selected.progress} />}
          <button onClick={() => onDetail(selected)}>查看任务</button>
        </div>}
      </div>
      <div className="vu-bar">
        {cinema && ready ? <>
          <strong>{time.toFixed(2)}s</strong>
          <button disabled={time >= end - 0.05} title="设置预览入点" onClick={() => setRange([time, end])}>入 {start.toFixed(2)}</button>
          <button disabled={time <= start + 0.05} title="设置预览出点" onClick={() => setRange([start, time])}>出 {end.toFixed(2)}</button>
          <button aria-label="重置预览区间" onClick={() => setRange(undefined)}><RotateCcw size={14} /></button>
        </> : <small>{selected.resolution.toUpperCase()}　·　{selected.aspectRatio}　·　{selected.modelName}</small>}
        <span className="vu-spacer" />
        <button onClick={() => onDetail(selected)}>镜头详情</button>
        <button disabled={!source} aria-label="下载原片" onClick={async () => {
          if (source) downloadBlob(await (await fetch(source)).blob(), selected.id + ".mp4");
        }}><Download size={15} /></button>
        <button aria-label={focus ? "退出专注" : "专注画布"} onClick={() => setFocus(!focus)}>{focus ? <X size={15} /> : <Expand size={15} />}</button>
        {cinema && <button className="vu-primary" onClick={editor}><Sparkles size={14} />编辑镜头</button>}
      </div>
      {error && <button className="vu-error" onClick={() => setError("")}>{error} <X size={14} /></button>}
      <section className="vu-reel">
        <div className="vu-reel-head">
          <b>{cinema ? "时间线" : "作品库"}</b><small>{cinema ? formatTimecode(total) : String(visible.length).padStart(2, "0")}</small>
          <span className="vu-spacer" />
          {cinema ? <>
            <button aria-pressed={continuous} onClick={() => setContinuous(!continuous)}>连续播放</button>
            <input aria-label="时间线缩放" type="range" min="14" max="40" value={scale} onChange={e => setScale(+e.target.value)} />
          </> : <>
            <button aria-pressed={!favorites} onClick={() => setFavorites(false)}>全部</button>
            <button aria-pressed={favorites} onClick={() => setFavorites(true)}>已收藏</button>
          </>}
          <button aria-label="展开作品库" onClick={() => { setFocus(false); onHistory(); }}><LayoutGrid size={15} /></button>
          {([-1, 1] as const).map(dir => <button key={dir} aria-label={dir === -1 ? "向左浏览" : "向右浏览"}
            onClick={() => strip.current?.scrollBy({ left: dir * 320, behavior: "smooth" })}>
            {dir === -1 ? <ChevronLeft size={15} /> : <ChevronRight size={15} />}
          </button>)}
        </div>
        <div className="vu-strip" ref={strip}>
          {!visible.length && <small>点击画布上方的书签收藏镜头</small>}
          {visible.map((clip, i) => <button key={clip.id} aria-current={selected === clip}
            aria-label={"切换镜头 " + (i + 1)} title={clip.prompt} onClick={event => {
              if (cinema && clip === selected && event.detail) {
                const bounds = event.currentTarget.getBoundingClientRect();
                transport.current?.seek(duration * (event.clientX - bounds.left) / bounds.width);
                return;
              }
              choose(clip.id);
            }}
            style={cinema ? { width: Math.max(108, clip.durationSec * scale) } : undefined}>
            <div><ClipCover task={clip} api={api} />
              {cinema && selected === clip && source && <FilmStrip source={source} />}
              <span>{clip.status === "done" ? formatTimecode(clip.durationSec) : VIDEO_STATUS_TEXT[clip.status]}</span>
              {cinema && selected === clip && <i style={{ left: time / duration * 100 + "%" }} />}
            </div>
            <small>{masters.has(clip.id) ? "★ " : ""}{String(i + 1).padStart(2, "0")}　{clip.prompt.split(/[，。\n,]/)[0].slice(0, 8)}</small>
          </button>)}
        </div>
      </section>
      {panel === "frames" && video && <FramePicker video={video} canEnd={canEnd} onClose={() => setPanel(null)}
        onFrame={(frame, last) => { setPanel(null); onFrame(frame, last); editor(); }} />}
      {(panel === "compare" || panel === "history") && <VideoReview api={api} active={selected} clips={clips}
        group={group} history={panel === "history"} mainId={mainId} onClose={() => setPanel(null)}
        onReuse={clip => { setPanel(null); onReuse(clip); editor(); }}
        onAdopt={clip => {
          const next = new Set(masters);
          family(clip, clips).forEach(item => next.delete(item.id));
          next.add(clip.id);
          setMasters(next);
          writeStorageItem(storageKey + ":main", [...next].join("|"));
          setPanel(null);
          choose(clip.id);
        }} />}
    </div>
  );
}
