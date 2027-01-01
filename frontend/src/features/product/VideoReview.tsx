import { useEffect, useRef, useState } from "react";
import { Check, Download, Pause, Play, X, ZoomIn } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { downloadBlob } from "../chat/result-files";
import { useStudioBlob } from "./StudioMedia";
import { useWorkVideo } from "./useWorkVideo";
import { formatCreatedAt, formatTimecode, taskModelLabel, type VideoFrameRef, type VideoStudioApi, type VideoTask } from "./videoStudioApi";

// 左右同步对比最常用，作为默认布局；其余布局使用较少，收在「对比布局」下拉里。
const layouts = [["左右", "左右对比"], ["上下", "上下对比"], ["滑动", "滑动对比"], ["A/B", "A/B 按住对比"], ["四宫格", "四宫格"]] as const;
type Layout = typeof layouts[number][0];

/** 对比选项用创建时间和描述开头区分，同一模型的多条视频也能分清。 */
function clipName(task: VideoTask) {
  return `${formatCreatedAt(task.createdAt)} · ${task.prompt.split(/[，。\n,]/)[0].slice(0, 12)}`;
}

function CompareFilm({ api, task, selected, choose }: {
  api: VideoStudioApi;
  task: VideoTask;
  selected: boolean;
  choose: () => void;
}) {
  // 每个画格边下边播，四宫格不再同时下载四段完整视频。
  const media = useWorkVideo(api.videoStream.path(task.id), api.videoStream.load, api.videoStream.apiBase, api.videoStream.accessToken);
  return (
    <button className="vu-pane" aria-pressed={selected} onClick={choose}>
      {media.src ? <video muted playsInline preload="auto" src={media.src} onError={media.onError} /> : <span>{media.error || "正在读取视频…"}</span>}
      <b>{selected && <Check size={14} />} {clipName(task)}</b>
      <small>{taskModelLabel(task)} · {task.aspectRatio} · {task.resolution} · {task.durationSec}s</small>
    </button>
  );
}

type ReviewProps = {
  api: VideoStudioApi;
  clips: VideoTask[];
  active: VideoTask;
  sequence: VideoTask[];
  onClose: () => void;
  onSelect: (task: VideoTask) => void;
  onReuse: (task: VideoTask) => void;
  history: boolean;
};

/** 对比已完成的视频，或按创建顺序查看续拍序列。关闭时销毁播放器，查看与复用参数由父级处理。 */
export function VideoReview({ api, clips, active, sequence, onClose, onSelect, onReuse, history }: ReviewProps) {
  const [log, setLog] = useState(history);
  const [layout, setLayout] = useState<Layout>("左右");
  const [a, setA] = useState(active.id);
  // 默认配同画幅的视频，避免横竖屏叠在一起对比。
  const [b, setB] = useState(() => {
    const others = clips.filter(item => item.id !== active.id);
    return (others.find(item => item.aspectRatio === active.aspectRatio) ?? others[0])?.id;
  });
  const [chosen, setChosen] = useState(active.id);
  const [wipe, setWipe] = useState(50);
  const [held, setHeld] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [error, setError] = useState("");
  const [diff, setDiff] = useState(false);
  const wall = useRef<HTMLDivElement>(null);
  const selected = clips.find(item => item.id === chosen) ?? active;
  const left = clips.find(item => item.id === a) ?? active;
  const right = clips.find(item => item.id === b && item !== left) ?? clips.find(item => item !== left);
  const pair = right ? [left, right] : [left];
  const visible = layout === "四宫格" ? [...new Set([...pair, ...sequence, ...clips])].slice(0, 4) : pair;
  const duration = Math.min(...visible.map(item => item.durationSec));
  const ids = JSON.stringify(visible.map(item => item.id));
  const poster = useStudioBlob(log ? selected.id : undefined, api.thumbnail);

  function seek(next: number) {
    setTime(next);
    wall.current?.querySelectorAll("video").forEach(video => { video.currentTime = next; });
  }

  useEffect(() => {
    setPlaying(false);
    setError("");
    seek(0);
  }, [ids, log]);

  useEffect(() => {
    if (!playing || !wall.current) return;
    const videos = Array.from(wall.current.querySelectorAll("video"));
    if (videos.length !== visible.length) {
      setPlaying(false);
      setError("请等待对比视频加载完成后播放");
      return;
    }
    let cancelled = false;
    let frame = 0;
    // 最短片段结束时一起暂停。以第一路的媒体时间纠正其余视频的漂移。
    function tick() {
      const now = videos[0].currentTime;
      if (now >= duration || videos.some(video => video.ended)) {
        setPlaying(false);
        seek(0);
        return;
      }
      setTime(now);
      for (const video of videos.slice(1)) {
        if (!video.seeking && Math.abs(video.currentTime - now) > 0.08) video.currentTime = now;
      }
      frame = requestAnimationFrame(tick);
    }
    setError("");
    Promise.all(videos.map(video => video.play())).then(() => {
      if (!cancelled) tick();
    }).catch(() => {
      if (cancelled) return;
      setError("播放失败，请检查片段是否可用");
      setPlaying(false);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      videos.forEach(video => video.pause());
    };
  }, [playing, ids, duration, visible.length]);

  function side(first: boolean, id: string) {
    if (first) {
      if (id === b) setB(a);
      setA(id);
    }
    if (!first) {
      if (id === a && b) setA(b);
      setB(id);
    }
    setChosen(id);
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent backdropClassName="vu-shade" className={log ? "vu-modal vu-history" : "vu-modal"}>
        <header>
          <DialogTitle>{log ? "镜头序列" : "视频对比"}</DialogTitle>
          {!log && right && <select aria-label="对比布局" value={layout} onChange={event => {
            const next = event.target.value as Layout;
            setLayout(next);
            setHeld(false);
            if (!pair.includes(selected)) setB(selected.id);
            if (next === "A/B" && selected === left) setChosen(right.id);
          }}>{layouts.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>}
          <DialogClose aria-label="关闭审片"><X size={16} /></DialogClose>
        </header>
        {log && <>
          {poster.file && <img className="vu-big" src={poster.file.url} alt="所选镜头封面" />}
          <p>{selected.prompt}</p>
          <small>按续拍先后排列 · 共 {sequence.length} 个镜头 · 合计 {formatTimecode(sequence.reduce((sum, item) => sum + item.durationSec, 0))}</small>
          <div className="vu-log">{sequence.map((clip, index) =>
            <button key={clip.id} aria-pressed={selected === clip} onClick={() => setChosen(clip.id)}>
              <b>镜头 {index + 1} · {taskModelLabel(clip)}{clip.id === active.id && " · 当前"}</b>
              <small>{new Date(clip.createdAt).toLocaleString()} · {clip.durationSec}s · {clip.resolution}</small>
              <span>{clip.prompt}</span>
            </button>)}</div>
        </>}
        {!log && !right && <p>当前只有一条可播放的视频。生成第二条后，即可同步对比。</p>}
        {!log && right && <>
          <div ref={wall} className="vu-wall" data-layout={layout} data-a={held}
            style={{ "--wipe": wipe + "%" } as React.CSSProperties}>
            {visible.map(clip => <CompareFilm key={clip.id} task={clip} api={api}
              selected={selected === clip} choose={() => {
                if (!pair.includes(clip)) setB(clip.id);
                setChosen(clip.id);
              }} />)}
            {layout === "滑动" && <input className="vu-wipe" aria-label="滑动分界" type="range" value={wipe} onChange={e => setWipe(+e.target.value)} />}
          </div>
          <div className="vu-transport">
            <button aria-label={playing ? "同步暂停" : "同步播放"} onClick={() => setPlaying(!playing)}>{playing ? <Pause size={16} /> : <Play size={16} />}</button>
            <span>{formatTimecode(time)}</span>
            <input aria-label="同步进度" type="range" value={time} min={0} step={0.01} max={duration} onChange={e => seek(+e.target.value)} />
            <span>{formatTimecode(duration)}</span>
          </div>
          {error && <p role="alert">{error}</p>}
          <div className="vu-sides">{pair.map((clip, i) =>
            <select key={i} aria-label={i ? "B 片段" : "A 片段"} value={clip.id} onChange={e => side(!i, e.target.value)}>
              {clips.map(item => <option key={item.id} value={item.id}>{i ? "B" : "A"} · {clipName(item)} · {item.aspectRatio}</option>)}
            </select>)}
            {layout === "A/B" && <button onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); setHeld(true); }}
              onLostPointerCapture={() => setHeld(false)} onKeyDown={e => { if (e.key === " ") setHeld(true); }}
              onKeyUp={() => setHeld(false)} onBlur={() => setHeld(false)}>按住看 A</button>}
            <button aria-expanded={diff} onClick={() => setDiff(!diff)}>参数差异</button>
          </div>
          {diff && <table><tbody>{[
            ["模型", taskModelLabel(left), taskModelLabel(right)], ["画幅", left.aspectRatio, right.aspectRatio],
            ["时长", left.durationSec + "s", right.durationSec + "s"], ["分辨率", left.resolution, right.resolution],
            ["画面描述", left.prompt, right.prompt],
          ].map(([label, x, y]) => <tr key={label}><th>{label}</th><td>{x}</td><td data-changed={x !== y}>{y}</td></tr>)}</tbody></table>}
        </>}
        <footer>
          {log && <button onClick={() => {
            if (selected !== active) setB(selected.id);
            setLog(false);
          }}>对比镜头</button>}
          <button onClick={() => onReuse(selected)}>复用参数</button>
          <button className="vu-primary" onClick={() => onSelect(selected)}><Check size={15} />在画布查看</button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

/** 以播放器媒体时间为基准解码相邻画面，支持导出和填入参考帧。 */
export function FramePicker({ video, onClose, onFrame, canEnd }: {
  video: HTMLVideoElement;
  onClose: () => void;
  onFrame: (frame: VideoFrameRef, last: boolean) => void;
  canEnd: boolean;
}) {
  const [fps, setFps] = useState(25);
  const [time, setTime] = useState(video.currentTime);
  const [zoom, setZoom] = useState(false);
  const [image, setImage] = useState("");
  const [error, setError] = useState("");
  const max = Math.ceil(video.duration * fps) - 1;
  const index = Math.min(max, Math.round(time * fps));
  const [thumbnails, setThumbnails] = useState<HTMLDivElement | null>(null);
  const start = Math.min(Math.max(0, max - 8), Math.max(0, index - 4));
  const frames = Array.from({ length: Math.min(9, max + 1) }, (_, i) => start + i);
  useEffect(() => {
    if (!thumbnails) return;
    const probe = document.createElement("video");
    probe.muted = true;
    probe.src = video.currentSrc;
    setImage("");
    setError("");
    const order = [...frames].sort((x, y) => Math.abs(x - index) - Math.abs(y - index));
    const canvases = thumbnails.querySelectorAll("canvas");
    canvases.forEach(canvas => canvas.getContext("2d")!.clearRect(0, 0, canvas.width, canvas.height));
    thumbnails.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "center" });
    function next() {
      const n = order.shift();
      if (n === undefined) return;
      probe.onseeked = () => {
        const canvas = canvases[n - start];
        canvas.getContext("2d")!.drawImage(probe, 0, 0, canvas.width, canvas.height);
        if (n === index) {
          const full = document.createElement("canvas");
          full.width = probe.videoWidth;
          full.height = probe.videoHeight;
          full.getContext("2d")!.drawImage(probe, 0, 0);
          setImage(full.toDataURL("image/png"));
        }
        next();
      };
      probe.currentTime = Math.min(video.duration - 0.001, (n + 0.1) / fps);
    }
    probe.onloadedmetadata = next;
    probe.onerror = () => setError("无法解码此片段");
    return () => {
      probe.onseeked = probe.onerror = probe.onloadedmetadata = null;
      probe.removeAttribute("src");
      probe.load();
    };
  }, [video, index, fps, start, thumbnails]);
  function apply(last: boolean) {
    onFrame({ url: image, label: "截帧 " + (index / fps).toFixed(3) + "s", source: "captured",
      width: video.videoWidth, height: video.videoHeight, id: crypto.randomUUID() }, last);
  }
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="vu-modal vu-capture" backdropClassName="vu-shade" onKeyDown={e => {
        if (e.target instanceof HTMLSelectElement || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
        e.preventDefault();
        setTime(Math.max(0, Math.min(max, index + (e.key === "ArrowLeft" ? -1 : 1))) / fps);
      }}>
        <header><DialogTitle>精准截帧</DialogTitle>
          <select aria-label="采样帧率" value={fps} onChange={e => setFps(+e.target.value)}>
            {[24, 25, 30, 50, 60].map(rate => <option key={rate} value={rate}>{rate} fps</option>)}
          </select>
          <button aria-pressed={zoom} onClick={() => setZoom(!zoom)}><ZoomIn size={16} />放大</button>
          <DialogClose aria-label="关闭截帧"><X size={16} /></DialogClose>
        </header>
        <div className="vu-zoom">{image ? <img src={image} alt="当前选帧" style={{ transform: zoom ? "scale(2)" : undefined }}
          onPointerMove={e => {
            const box = e.currentTarget.parentElement!.getBoundingClientRect();
            e.currentTarget.style.transformOrigin = (e.clientX - box.left) / box.width * 100 + "% " + (e.clientY - box.top) / box.height * 100 + "%";
          }} /> : error || "正在解码…"}</div>
        <div className="vu-transport">
          <button disabled={!index} onClick={() => setTime((index - 1) / fps)}>上一帧</button>
          <input type="range" aria-label="逐帧定位" min={0} max={max} value={index} onChange={e => setTime(+e.target.value / fps)} />
          <button disabled={index === max} onClick={() => setTime((index + 1) / fps)}>下一帧</button>
        </div>
        <div className="vu-frames" ref={setThumbnails}>{frames.map(n =>
          <button key={n} aria-pressed={n === index} onClick={() => setTime(n / fps)}><canvas width="176" height="99" />{(n / fps).toFixed(3)}</button>)}</div>
        <footer>
          <small>{(index / fps).toFixed(3)}s · 按所选帧率采样</small>
          <button disabled={!image} onClick={async () => downloadBlob(await (await fetch(image)).blob(), "frame-" + index + ".png")}><Download size={15} />保存 PNG</button>
          <button disabled={!image || !canEnd} onClick={() => apply(true)}>设为尾帧</button>
          <button className="vu-primary" disabled={!image} onClick={() => apply(false)}>设为首帧</button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
