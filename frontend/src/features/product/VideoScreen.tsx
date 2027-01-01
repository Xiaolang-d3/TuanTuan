import { useEffect, useRef, useState } from "react";
import {
  Camera, ChevronLeft, ChevronRight, Clapperboard, Columns2, Download, Expand,
  History, LayoutGrid, RotateCcw, Scissors, SlidersHorizontal, Star, X,
} from "lucide-react";
import { Popover, PopoverContent } from "../../components/ui/Popover";
import { downloadBlob } from "../chat/result-files";
import { useStudioBlob } from "./StudioMedia";
import { VideoStagePlayer, type StageTransport } from "./VideoStagePlayer";
import { FramePicker, VideoReview } from "./VideoReview";
import { formatTimecode, taskModelLabel, VIDEO_STATUS_TEXT, type VideoFrameRef, type VideoStudioApi, type VideoTask } from "./videoStudioApi";

type Props = {
  api: VideoStudioApi;
  tasks: VideoTask[];
  selected: VideoTask;
  cinema: boolean;
  suspended: boolean;
  canEnd: boolean;
  onSelect: (id: string) => void;
  onHistory: () => void;
  onDetail: (task: VideoTask) => void;
  /** 收藏或取消收藏，与创作页和「我的作品」共用同一个收藏状态。 */
  onStar: (task: VideoTask) => void;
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

/** 审片页和影院模式共用一个播放实例。复用、续拍和截帧交给父级回到创作页。 */
export function VideoScreen({
  api, tasks, selected, cinema, suspended, canEnd,
  onSelect, onHistory, onDetail, onStar, onReuse, onFrame, onExtend,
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
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState("");
  const [audio, setAudio] = useState<boolean>();
  const [favorites, setFavorites] = useState(false);
  const transport = useRef<StageTransport>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [autoId, setAutoId] = useState("");
  const ready = selected.status === "done";
  const clips = tasks.filter(task => task.status === "done");
  // 续拍得到的是下一个镜头，同一序列按创建先后排列，不是彼此可替换的版本。
  const sequence = family(selected, clips);
  const shot = sequence.indexOf(selected);
  const next = sequence[shot + 1];
  const visible = cinema ? sequence : favorites ? tasks.filter(item => item.starred) : tasks;
  const total = sequence.reduce((sum, item) => sum + item.durationSec, 0);
  const position = tasks.indexOf(selected);
  const title = selected.title || selected.prompt.split(/[，。\n,]/)[0] || `第 ${position + 1} 条`;
  const video = transport.current?.video();
  const source = ready && loaded === selected.id ? video?.currentSrc : undefined;

  useEffect(() => {
    setTime(0);
    setDuration(selected.durationSec);
    setAudio(undefined);
    setPanel(null);
    setError("");
    setZoom(1);
    // 仅移动缩略图行，避免浏览器把整个工作区滚到下方。
    const row = strip.current;
    const current = row?.querySelector<HTMLElement>('[aria-current="true"]');
    if (row && current) {
      const delta = current.getBoundingClientRect().left - row.getBoundingClientRect().left;
      row.scrollLeft += Math.min(0, delta) + Math.max(0, delta + current.offsetWidth - row.clientWidth);
    }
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
    };
  }

  const actions = <>
    <button onClick={openPicker}><Camera size={15} />精准截帧</button>
    <button aria-label="使用片尾续拍" onClick={extend}><Scissors size={15} />续拍</button>
    <button title="将原参数填回创作页，确认后再提交" onClick={() => onReuse(selected)}><RotateCcw size={14} />复用参数</button>
  </>;
  // 缩放、构图辅助和画布背景使用较少，收进「画布」弹层，页头只留对比、镜头序列和收藏。
  const canvasOptions = [
    { label: "缩放", value: String(zoom), set: (value: string) => setZoom(Number(value)), options: [["1", "适应"], ["1.5", "1.5×"], ["2", "2×"]] },
    { label: "构图辅助", value: guide, set: setGuide, options: [["", "无"], ["九宫格", "九宫格"], ["安全区", "安全区"], ["中心线", "中心线"]] },
    { label: "画布背景", value: background, set: setBackground, options: [["环境光", "环境光"], ["纯黑", "纯黑"], ["中灰", "中灰"]] },
  ];
  return (
    <main className={"vu-screen" + (focus ? " vu-focus" : "")}>
      {!cinema && !focus && <h1 className="reviewTitle" title={title}>{title}</h1>}
      <div className="reviewCard">
        <div className="vu-top">
          {(cinema || focus) && <h2>{title}</h2>}<small>第 {position + 1} / {tasks.length} 条</small>
          <Popover.Root>
            <Popover.Trigger render={<button type="button" className="vu-options" />}>
              <SlidersHorizontal size={15} aria-hidden="true" />画布
            </Popover.Trigger>
            <PopoverContent className="video-popover video-filter-popover" aria-label="画布设置" side="bottom" align="end" sideOffset={8}>
              {canvasOptions.map(item => <div key={item.label} className="video-popover-section">
                <span className="video-popover-label">{item.label}</span>
                <div className="video-filter-pills" role="group" aria-label={item.label}>
                  {item.options.map(([value, text]) => <button key={value} type="button" aria-pressed={item.value === value}
                    onClick={() => item.set(value)}>{text}</button>)}
                </div>
              </div>)}
            </PopoverContent>
          </Popover.Root>
          <button disabled={!ready} onClick={() => setPanel("compare")}><Columns2 size={15} />对比</button>
          {sequence.length > 1 && <button aria-label="镜头序列" title="查看续拍序列" onClick={() => setPanel("history")}>
            <History size={15} />镜头 {shot + 1}/{sequence.length}
          </button>}
          <button aria-label={selected.starred ? "取消收藏" : "收藏"} title={ready ? undefined : "生成完成后才能收藏"}
            aria-pressed={Boolean(selected.starred)} disabled={!ready} onClick={() => onStar(selected)}><Star size={15} /></button>
        </div>
        <div className="vu-canvas" data-bg={background} style={{ "--zoom": zoom } as React.CSSProperties}>
          {ready ? <VideoStagePlayer
            key={selected.id} task={selected} videoStream={api.videoStream} loadThumbnail={api.thumbnail}
            hasAudio={audio} onAudioChange={setAudio} transport={transport}
            suspended={suspended || !!panel} autoPlay={autoId === selected.id}
            onProgress={(sec, length) => { setLoaded(selected.id); setTime(sec); setDuration(length); }}
            onAdvance={cinema && continuous && next ? () => choose(next.id, true) : undefined}
            overlay={<>
              {background === "环境光" && <div className="vu-ambient"><ClipCover task={selected} api={api} /></div>}
              <div className="vu-guide" data-guide={guide} />
            </>}
          /> : <div className="vu-wait">
            <Clapperboard size={32} />
            <b>{VIDEO_STATUS_TEXT[selected.status]}</b>
            {selected.status === "running" && <progress max={100} value={selected.progress || undefined} />}
            <button onClick={() => onDetail(selected)}>查看任务</button>
          </div>}
        </div>
        <div className="vu-bar">
          <small>{selected.resolution.toUpperCase()}　·　{selected.aspectRatio}　·　{taskModelLabel(selected)}</small>
          {ready && <div className="vu-dock" role="group" aria-label="视频操作">{actions}</div>}
          <button onClick={() => onDetail(selected)}>视频详情</button>
          <button disabled={!source} aria-label="下载原片" onClick={async () => {
            if (source) downloadBlob(await (await fetch(source)).blob(), selected.id + ".mp4");
          }}><Download size={15} /></button>
          <button aria-label={focus ? "退出专注" : "专注画布"} onClick={() => setFocus(!focus)}>{focus ? <X size={15} /> : <Expand size={15} />}</button>
        </div>
        {error && <button className="vu-error" onClick={() => setError("")}>{error} <X size={14} /></button>}
      </div>
      <section className="vu-reel">
        <div className="vu-reel-head">
          <b>{cinema ? "镜头序列" : "生成记录"}</b><small>{cinema ? formatTimecode(total) : String(visible.length).padStart(2, "0")}</small>
          <span className="vu-spacer" />
          {cinema ? <>
            <button aria-pressed={continuous} disabled={sequence.length < 2} title="按续拍顺序依次播放" onClick={() => setContinuous(!continuous)}>连续播放</button>
            <input aria-label="时间线缩放" type="range" min="14" max="40" value={scale} onChange={e => setScale(+e.target.value)} />
          </> : <>
            <button aria-pressed={!favorites} onClick={() => setFavorites(false)}>全部</button>
            <button aria-pressed={favorites} onClick={() => setFavorites(true)}>已收藏</button>
          </>}
          <button aria-label="展开生成记录" onClick={() => { setFocus(false); onHistory(); }}><LayoutGrid size={15} /></button>
          {([-1, 1] as const).map(dir => <button key={dir} aria-label={dir === -1 ? "向左浏览" : "向右浏览"}
            onClick={() => strip.current?.scrollBy({ left: dir * 320, behavior: "smooth" })}>
            {dir === -1 ? <ChevronLeft size={15} /> : <ChevronRight size={15} />}
          </button>)}
        </div>
        <div className="vu-strip" ref={strip}>
          {!visible.length && <small>{cinema ? "当前视频尚未生成完成" : "点击画布上方的星标收藏视频"}</small>}
          {visible.map((clip, i) => <button key={clip.id} aria-current={selected === clip}
            aria-label={cinema ? `切换到镜头 ${i + 1}` : `切换到第 ${i + 1} 条`} title={clip.title || clip.prompt} onClick={event => {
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
            <small>{String(i + 1).padStart(2, "0")}　{clip.title || clip.prompt.split(/[，。\n,]/)[0]}</small>
          </button>)}
        </div>
      </section>
      {panel === "frames" && video && <FramePicker video={video} canEnd={canEnd} onClose={() => setPanel(null)}
        onFrame={(frame, last) => { setPanel(null); onFrame(frame, last); }} />}
      {(panel === "compare" || panel === "history") && <VideoReview api={api} active={selected} clips={clips}
        sequence={sequence} history={panel === "history"} onClose={() => setPanel(null)}
        onReuse={clip => { setPanel(null); onReuse(clip); }}
        onSelect={clip => { setPanel(null); choose(clip.id); }} />}
    </main>
  );
}
