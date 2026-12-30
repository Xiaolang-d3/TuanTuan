import { memo, useEffect, useState, type ReactNode } from "react";
import { Film, Image, Play, Presentation } from "lucide-react";
import { StudioDialog, StudioThumb, useStudioBlob } from "./StudioMedia";
import { useWorkVideo } from "./useWorkVideo";
import { formatTimecode } from "./videoStudioApi";
import type { WorksApi, WorkItem } from "./worksApi";
import "./WorkPreview.css";

const framing = { center: "推荐取景", top: "偏上", bottom: "偏下", contain: "完整显示" } as const;
type Frame = { src: string; time: number; duration: number };

/** 可随页面状态保存的构图、从零开始的页码或视频缩略帧。 */
export type WorkCover = { focus?: keyof typeof framing; slide?: number; frame?: Frame };

type Props = { apiBase?: string; accessToken?: string; work: WorkItem; load: WorksApi["blob"]; cacheScope?: string; cover?: WorkCover };
type PickerProps = Props & { onChange: (value: WorkCover) => void; onClose: () => void };

/** 根据作品的可用资源判断能否更换封面。 */
export function canChooseCover(work: WorkItem): boolean {
  if (work.kind === "image") return Boolean(work.thumbnail_path);
  if (work.kind === "video") return Boolean(work.download_path);
  return work.slides.length > 1;
}

function Poster({ work, cover, src, page, children }: {
  work: WorkItem; cover?: WorkCover; src?: string; page?: number; children?: ReactNode;
}) {
  const [long, setLong] = useState(Boolean(work.width && work.height && work.height > work.width * 2.4));
  const focus = cover?.focus ?? "center";
  const longShot = long && work.kind === "image" && focus === "center";
  const selected = page ?? cover?.slide ?? 0;
  const count = work.slides.length;
  const asset = src ? <img src={src} alt="" draggable={false} /> : children;
  const Icon = work.kind === "presentation" ? Presentation : work.kind === "video" ? Film : Image;
  const seconds = cover?.frame?.duration ?? work.duration_sec;

  return <span aria-hidden="true" className={`work-poster is-${work.kind}${longShot ? " is-long" : ""}`} data-focus={focus}
    onLoadCapture={event => {
      const img = event.target;
      if (!(img instanceof HTMLImageElement)) return;
      if (work.kind === "image") setLong(img.naturalHeight > img.naturalWidth * 2.4);
      // 从真实封面缩采样得到衬底色，保留透明图片的棋盘底。
      if (work.kind === "image" && focus !== "contain") return;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      context.drawImage(img, 0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      event.currentTarget.style.setProperty("--wash", `rgb(${r} ${g} ${b})`);
    }}>
    {!asset ? <span className="work-preview-missing"><Icon size={18} />预览不可用</span>
      : work.kind === "presentation" && count ? <span className={`work-preview-paper${selected % 2 ? " is-reverse" : ""}`}>
        {asset}
        <span>
          <small>{String(selected + 1).padStart(2, "0")} / {count}</small>
          <b>{selected ? work.slides[selected]?.label : work.title}</b>
          <small>{work.summary}</small>
        </span>
      </span> : asset}
    {longShot && <span className="work-preview-badge">长图</span>}
    {work.kind === "video" && <span className="work-preview-badge"><Play size={10} fill="currentColor" />
      {seconds ? formatTimecode(Math.round(seconds)).replace(/^0/, "") : "视频"}
    </span>}
    {work.kind === "presentation" && count > 0 && <span className="work-preview-badge is-page">
      {page === undefined ? `${count} 页` : `${page + 1} / ${count}`}
    </span>}
  </span>;
}

/** 在作品按钮中渲染真实封面，桌面端停留 600 毫秒后允许翻页或静音播放。 */
export const WorkPreview = memo(function WorkPreview({ work, load, cacheScope, cover, compact, apiBase, accessToken }: Props & { compact?: boolean }) {
  const [page, setPage] = useState<number>();
  const [active, setActive] = useState(false);
  const [hovered, setHovered] = useState<HTMLSpanElement>();
  const video = work.kind === "video";
  const count = work.slides.length;
  const selected = page ?? cover?.slide ?? 0;
  const slide = work.slides[selected];
  const path = selected === 0 && slide?.thumbnail_path && work.thumbnail_path
    ? work.thumbnail_path : slide?.thumbnail_path ?? slide?.preview_path ?? work.thumbnail_path;
  const movie = useWorkVideo(video && active ? work.download_path ?? undefined : undefined, load, apiBase, accessToken);

  function stop() {
    setHovered(undefined);
    setActive(false);
    setPage(undefined);
  }

  useEffect(() => {
    if (!hovered) return;
    if (compact) return stop();
    const timer = window.setTimeout(() => setActive(true), 600);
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
  }, [hovered, compact]);

  return <span className={`work-preview${page !== undefined ? " is-flipping" : ""}`} aria-hidden="true"
    data-focus={cover?.focus ?? "center"}
    onMouseEnter={event => {
      if (compact || document.hidden || !(video ? work.download_path : count > 1)) return;
      if (window.matchMedia?.("(hover: hover) and (min-width: 950px) and (prefers-reduced-motion: no-preference)").matches) {
        setHovered(event.currentTarget);
      }
    }}
    onMouseMove={event => {
      if (!active || video || event.buttons) return;
      const rect = event.currentTarget.getBoundingClientRect();
      const pages = Math.min(5, count);
      setPage(Math.min(pages - 1, Math.max(0, Math.floor((event.clientX - rect.left) / rect.width * pages))));
    }}
    onPointerDown={stop} onMouseLeave={stop}>
    <Poster work={work} cover={cover} page={page} src={cover?.frame?.src}>
      {path && !cover?.frame && <StudioThumb id={path} load={load} cacheScope={cacheScope} />}
    </Poster>
    {movie.src && <video src={movie.src} muted playsInline autoPlay
      onLoadedMetadata={event => { if (cover?.frame) event.currentTarget.currentTime = cover.frame.time; }}
      onPlaying={event => event.currentTarget.classList.add("is-playing")} onEnded={stop} onError={movie.onError ?? stop} />}
  </span>;
});

const samplePoints = [0.08, 0.28, 0.5, 0.72, 0.92];

function VideoOptions({ work, load, cover, onChange, apiBase, accessToken }: Props & { onChange: PickerProps["onChange"] }) {
  const movie = useWorkVideo(work.download_path ?? undefined, load, apiBase, accessToken);
  const [samples, setSamples] = useState<{ frame: Frame; score: number }[]>([]);
  const frames = samples.filter(item => item.score > 0);
  const best = Math.max(...frames.map(item => item.score));
  const selectedTime = cover?.frame?.time ?? frames.find(item => item.score === best)?.frame.time;
  const complete = samples.length === samplePoints.length;
  const [failed, setFailed] = useState(false);

  // 逐帧等待 seeked 后再绘制，避免抓到前一次定位的画面。
  function capture(media: HTMLVideoElement) {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 200 / Math.max(media.videoWidth, media.videoHeight));
    canvas.width = Math.round(media.videoWidth * scale);
    canvas.height = Math.round(media.videoHeight * scale);
    const context = canvas.getContext("2d")!;
    context.drawImage(media, 0, 0, canvas.width, canvas.height);
    // 沿用原型的相邻像素对比度评分，跳过纯色帧，默认选中细节最丰富的一帧。
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let score = 0;
    for (let i = 4; i < pixels.length; i += 16) {
      score += Math.abs(pixels[i] - pixels[i - 4]) + Math.abs(pixels[i + 1] - pixels[i - 3]);
    }
    const frame = { src: canvas.toDataURL("image/webp", 0.92), time: media.currentTime, duration: media.duration };
    const next = [...samples, { frame, score }];
    setSamples(next);
    if (next.length < samplePoints.length) media.currentTime = media.duration * samplePoints[next.length];
  }

  return <>
    {movie.src && !complete && <video hidden muted playsInline src={movie.src} aria-label="封面帧预览"
      onLoadedMetadata={({ currentTarget }) => {
        if (!Number.isFinite(currentTarget.duration) || !currentTarget.duration) return setFailed(true);
        currentTarget.currentTime = currentTarget.duration * samplePoints[samples.length];
      }} onSeeked={event => capture(event.currentTarget)} onError={movie.onError ?? (() => setFailed(true))} />}
    {frames.map(({ frame }) => <button type="button" key={frame.time} aria-pressed={selectedTime === frame.time}
      onClick={() => onChange({ frame })}>
      <Poster work={work} src={frame.src} />{frame.time.toFixed(1)} 秒
    </button>)}
    {movie.error || failed ? <span role="alert">无法读取视频，请关闭后重试</span>
      : !complete && <span role="status">正在提取画面…</span>}
    {complete && !frames.length && <span role="status">没有可用的预览帧</span>}
  </>;
}

/** 点击真实取景图、幻灯片或视频帧，立即回传列表封面并关闭弹窗。 */
export function WorkCoverPicker({ work, load, cacheScope, cover, onChange, onClose, apiBase, accessToken }: PickerProps) {
  const image = useStudioBlob(work.kind === "image" ? work.thumbnail_path ?? undefined : undefined, load, cacheScope);
  function apply(value: WorkCover) {
    onChange(value);
    onClose();
  }

  return <StudioDialog title="选择预览封面" onClose={onClose}>
    <div className="work-cover-picker">
      <div className="work-cover-options">
        {work.kind === "image" && (image.file ? (Object.keys(framing) as Array<keyof typeof framing>).map(focus =>
          <button key={focus} type="button" aria-label={framing[focus]} aria-pressed={(cover?.focus ?? "center") === focus}
            onClick={() => apply({ focus })}>
            <Poster work={work} src={image.file?.url} cover={{ focus }} />{framing[focus]}
          </button>) : image.error ? <span role="alert">无法读取图片</span> : <span role="status">正在读取图片…</span>)}
        {work.kind === "presentation" && work.slides.map((slide, index) =>
          <button key={slide.index} type="button" aria-label={`第 ${index + 1} 页`} aria-pressed={(cover?.slide ?? 0) === index}
            onClick={() => apply({ slide: index })}>
            <Poster work={work} page={index}><StudioThumb id={slide.thumbnail_path ?? slide.preview_path} load={load} cacheScope={cacheScope} /></Poster>
            第 {index + 1} 页
          </button>)}
        {work.kind === "video" && <VideoOptions apiBase={apiBase} accessToken={accessToken} work={work} load={load} cover={cover} onChange={apply} />}
      </div>
      <p>点击应用，仅改变作品列表的预览。</p>
    </div>
  </StudioDialog>;
}
