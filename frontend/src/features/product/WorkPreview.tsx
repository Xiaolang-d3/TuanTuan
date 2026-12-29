import { useEffect, useRef, useState } from "react";
import { Film, Layers, Play, Presentation } from "lucide-react";
import { StudioDialog, StudioThumb, useStudioBlob } from "./StudioMedia";
import { formatTimecode } from "./videoStudioApi";
import type { WorksApi, WorkItem } from "./worksApi";
import "./WorkPreview.css";

const framing = {
  contain: "完整显示", center: "居中裁切", top: "顶部对齐", bottom: "底部对齐", left: "左侧对齐", right: "右侧对齐",
} as const;

/** 可随页面状态保存的构图、从零开始的页码或视频缩略帧。 */
export type WorkCover = {
  focus?: keyof typeof framing;
  slide?: number;
  frame?: { src: string; time: number; duration: number };
};

type Props = { work: WorkItem; load: WorksApi["blob"]; cacheScope?: string; cover?: WorkCover };
type PickerProps = Props & { onChange: (value: WorkCover) => void; onClose: () => void };

/** 根据作品的可用资源判断能否更换封面。 */
export function canChooseCover(work: WorkItem): boolean {
  if (work.kind === "image") return Boolean(work.thumbnail_path);
  if (work.kind === "video") return Boolean(work.download_path);
  return work.slides.length > 1;
}

function canHover() {
  return window.matchMedia?.("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)").matches;
}

/** 在作品按钮内显示真实封面。紧凑视图只显示静态缩略图。 */
export function WorkPreview({ work, load, cacheScope, cover, compact }: Props & { compact?: boolean }) {
  const [page, setPage] = useState<number>();
  const [duration, setDuration] = useState<number>();
  const [playing, setPlaying] = useState(false);
  const [hovered, setHovered] = useState<HTMLSpanElement>();
  useEffect(() => {
    if (!hovered) return;
    // 仅在悬停期间观察当前卡片，避免给列表中的每个视频绑定全局监听。
    const timer = window.setTimeout(() => setPlaying(true), 600);
    const stop = () => {
      setHovered(undefined);
      setPlaying(false);
    };
    const hide = () => { if (document.hidden) stop(); };
    const observer = new IntersectionObserver(entries => {
      if (!entries[0].isIntersecting) stop();
    });
    observer.observe(hovered);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("blur", stop);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("blur", stop);
    };
  }, [hovered]);
  const video = work.kind === "video";
  const deck = work.kind === "presentation";
  const count = work.slides.length;
  const selected = page ?? cover?.slide ?? 0;
  const path = work.slides[selected]?.preview_path ?? work.thumbnail_path;
  const seconds = duration ?? cover?.frame?.duration ?? work.duration_sec;
  const movie = useStudioBlob(playing ? work.download_path ?? undefined : undefined, load);

  return <span className={`work-preview is-${work.kind}${compact ? " is-compact" : ""}`} aria-hidden="true"
    data-focus={cover?.focus ?? (deck ? "contain" : "center")}
    onMouseEnter={event => {
      if (compact || !video || !work.download_path || !canHover()) return;
      setHovered(event.currentTarget);
    }}
    onMouseMove={event => {
      if (compact || !deck || count < 2 || !canHover()) return;
      const rect = event.currentTarget.getBoundingClientRect();
      setPage(Math.min(count - 1, Math.max(0, Math.floor((event.clientX - rect.left) / rect.width * count))));
    }}
    onMouseLeave={() => {
      setHovered(undefined);
      setPlaying(false);
      setPage(undefined);
    }}>
    {video && cover?.frame ? <img src={cover.frame.src} alt="" /> : path ? (
      <StudioThumb id={path} load={load} cacheScope={cacheScope} width={work.width ?? undefined}
        height={work.height ?? undefined} showPlaceholderText={false} />
    ) : video ? <Film size={32} /> : <><Presentation size={32} />PPTX</>}
    {movie.file && <video src={movie.file.url} muted autoPlay playsInline loop
      onLoadedMetadata={event => setDuration(event.currentTarget.duration)} onError={() => setPlaying(false)} />}
    {video && !compact && <span className="work-preview-badge"><Play size={12} fill="currentColor" />{seconds ? formatTimecode(seconds) : "视频"}</span>}
    {deck && count > 0 && !compact && <span className="work-preview-badge"><Layers size={14} />
      {page === undefined ? `${count} 页` : `${page + 1} / ${count}`}
    </span>}
  </span>;
}

/** 在独立草稿中选择构图、幻灯片或视频帧，确认后回传并关闭弹窗。 */
export function WorkCoverPicker({ work, load, cacheScope, cover, onChange, onClose }: PickerProps) {
  const [draft, setDraft] = useState<WorkCover>(cover ?? {});
  const video = work.kind === "video";
  const movie = useStudioBlob(video ? work.download_path ?? undefined : undefined, load);
  const player = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(cover?.frame?.time ?? 0);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  function save(value: WorkCover) {
    onChange(value);
    onClose();
  }

  function saveSelection() {
    if (!video) return save(draft);
    // 只保存小尺寸 JPEG，避免原始帧占满标签页存储空间。
    const media = player.current!;
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 200 / Math.max(media.videoWidth, media.videoHeight));
    canvas.width = Math.round(media.videoWidth * scale);
    canvas.height = Math.round(media.videoHeight * scale);
    canvas.getContext("2d")!.drawImage(media, 0, 0, canvas.width, canvas.height);
    save({ frame: { src: canvas.toDataURL("image/jpeg", 0.8), time: media.currentTime, duration } });
  }

  return <StudioDialog title="设置封面" onClose={onClose}>
    <div className="work-cover-picker">
      <div className="work-cover-stage">
        {!video ? <WorkPreview work={work} load={load} cacheScope={cacheScope} cover={draft} compact />
          : movie.error || failed ? <span role="alert">无法读取视频，请关闭后重试</span>
          : movie.file ? <video ref={player} src={movie.file.url} muted playsInline aria-label="封面帧预览"
            onLoadedMetadata={event => {
              setDuration(event.currentTarget.duration);
              if (time) event.currentTarget.currentTime = time;
            }}
            onLoadedData={event => setReady(!event.currentTarget.seeking)}
            onSeeked={() => setReady(true)} onError={() => setFailed(true)} />
          : <span role="status">正在读取视频…</span>}
      </div>
      {video && <label>封面时间 · {time.toFixed(2)} 秒
        <input type="range" aria-label="封面时间" min="0" max={Math.max(0, duration - 0.01)} step="0.01"
          value={time} disabled={!duration || failed} onChange={event => {
            setReady(false);
            setTime(event.target.valueAsNumber);
            player.current!.currentTime = event.target.valueAsNumber;
          }} />
      </label>}
      {work.kind === "image" && <div className="work-cover-options" role="group" aria-label="图片构图">
        {(Object.keys(framing) as Array<keyof typeof framing>).map(focus => <button key={focus} type="button"
          aria-pressed={(draft.focus ?? "center") === focus} onClick={() => setDraft({ focus })}>{framing[focus]}</button>)}
      </div>}
      {work.kind === "presentation" && <div className="work-cover-options" role="group" aria-label="选择封面页">
        {work.slides.map((slide, index) => <button key={slide.index} type="button" aria-label={`第 ${index + 1} 页`}
          aria-pressed={(draft.slide ?? 0) === index} onClick={() => setDraft({ slide: index })}>
          <StudioThumb id={slide.preview_path} load={load} cacheScope={cacheScope} showPlaceholderText={false} />
          第 {index + 1} 页
        </button>)}
      </div>}
      <footer>
        <button type="button" onClick={() => save({})}>恢复默认</button>
        <button type="button" className="studio-primary" disabled={video && (!ready || failed)} onClick={saveSelection}>保存封面</button>
      </footer>
    </div>
  </StudioDialog>;
}
