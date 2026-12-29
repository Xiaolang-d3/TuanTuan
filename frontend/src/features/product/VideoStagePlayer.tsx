import { useImperativeHandle, type Ref, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Film,
  Image as ImageIcon,
  Maximize2,
  Pause,
  Play,
  Repeat,
  SplitSquareHorizontal,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useStudioBlob } from "./StudioMedia";
import { buildWaveformBars, formatTimecode, type VideoStudioApi, type VideoTask } from "./videoStudioApi";

export type StageTransport = {
  video: () => HTMLVideoElement | null;
  pause: () => void;
  seek: (seconds: number) => void;
  toggle: () => void;
};

const SPEEDS = [0.5, 1, 1.5] as const;
const FRAME_STEP_SEC = 1 / 24;

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function formatStageTime(seconds: number, precise: boolean): string {
  const base = formatTimecode(seconds);
  if (!precise) return base;
  const tenths = Math.floor((Math.max(0, seconds) % 1) * 10);
  return `${base}.${tenths}`;
}

/**
 * 画廊卡片封面与桌面端悬停静音轻预览：使用带鉴权的真实缩略图，非 16:9 画面采用模糊底图防裁切。
 * @param props 任务数据、API 加载器与画廊布局模式。
 */
export function VideoCardPreview({
  task,
  loadThumbnail,
  loadVideo,
  galleryLayout = "grid",
}: {
  task: VideoTask;
  loadThumbnail: VideoStudioApi["thumbnail"];
  loadVideo: VideoStudioApi["videoFile"];
  galleryLayout?: "grid" | "natural";
}) {
  const rootRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [hovering, setHovering] = useState(false);

  useEffect(() => {
    if (visible || !rootRef.current) return;
    const observer = new IntersectionObserver(
      entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: "160px" },
    );
    observer.observe(rootRef.current);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const reducedMotion = prefersReducedMotion();
  const thumb = useStudioBlob(visible ? task.id : undefined, loadThumbnail);
  const hoverVideo = useStudioBlob(hovering && !reducedMotion ? task.id : undefined, loadVideo);
  const letterbox = galleryLayout === "grid" && task.aspectRatio !== "16:9";
  const coverUrl = thumb.file?.url ?? task.firstFrame?.url;

  function startHover() {
    if (task.status !== "done" || reducedMotion) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setHovering(true), 280);
  }

  function stopHover() {
    window.clearTimeout(timerRef.current);
    setHovering(false);
  }

  return (
    <span
      ref={rootRef}
      className={`video-card-preview${hovering ? " is-previewing" : ""}${letterbox ? " is-letterboxed" : ""}`}
      onMouseEnter={startHover}
      onMouseLeave={stopHover}
    >
      {hovering && hoverVideo.file ? (
        <video
          src={hoverVideo.file.url}
          muted
          autoPlay
          loop
          playsInline
          className={letterbox ? "video-card-contain" : undefined}
        />
      ) : coverUrl && !thumb.error ? (
        <>
          {letterbox && <img src={coverUrl} alt="" className="video-card-backdrop" aria-hidden="true" />}
          <img src={coverUrl} alt="" className={letterbox ? "video-card-contain" : undefined} onError={thumb.invalid} />
        </>
      ) : (
        <span className="studio-placeholder">
          <Film aria-hidden="true" />
          <span>{thumb.error ? "预览不可用" : "加载预览…"}</span>
        </span>
      )}
      <span className="video-card-vignette" aria-hidden="true" />
      {!hovering && (
        <span className="video-card-play-badge" aria-hidden="true">
          <Play size={16} fill="currentColor" />
        </span>
      )}
      {hovering && (
        <span className="video-card-preview-pill">静音预览中</span>
      )}
    </span>
  );
}

/**
 * 视频详情页真实视频播放器，支持播停、逐帧步进、音频波形时间轴、对比原首帧与截帧。
 * @param props 视频任务、媒体加载器、成片音轨状态及截帧回调。
 * @returns 视频播放器及控制栏。
 */
export function VideoStagePlayer({
  task,
  loadVideo,
  loadThumbnail,
  hasAudio,
  onAudioChange,
  autoPlay = true,
  onSaveFrame,
  onDownloadFrame,
  transport, overlay, suspended, onProgress, onAdvance, range,
}: {
  transport?: Ref<StageTransport>;
  overlay?: ReactNode;
  suspended?: boolean;
  onProgress?: (time: number, duration: number) => void;
  onAdvance?: () => void;
  range?: [number, number];
  task: VideoTask;
  loadVideo: VideoStudioApi["videoFile"];
  loadThumbnail: VideoStudioApi["thumbnail"];
  hasAudio: boolean | undefined;
  onAudioChange: (present: boolean) => void;
  autoPlay?: boolean;
  onSaveFrame?: (dataUrl: string, currentSec: number) => void;
  onDownloadFrame?: (dataUrl: string, currentSec: number) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  const media = useStudioBlob(task.id, loadVideo);
  const poster = useStudioBlob(task.id, loadThumbnail);

  const [playing, setPlaying] = useState(() => autoPlay && !prefersReducedMotion());
  const [loop, setLoop] = useState(true);
  const [muted, setMuted] = useState(false);
  const [speedIndex, setSpeedIndex] = useState(1);
  const [currentSec, setCurrentSec] = useState(0);
  const [duration, setDuration] = useState(Math.max(1, task.durationSec));
  const [fineStepping, setFineStepping] = useState(false);
  const [comparingFirst, setComparingFirst] = useState(false);

  const speed = SPEEDS[speedIndex];
  const waveformBars = useMemo(
    () => (hasAudio ? buildWaveformBars(task.id) : []),
    [task.id, hasAudio],
  );

  useEffect(() => {
    setCurrentSec(0);
    setDuration(Math.max(1, task.durationSec));
    setFineStepping(false);
    setComparingFirst(false);
    setMuted(false);
    setPlaying(autoPlay && !prefersReducedMotion());
  }, [autoPlay, task.durationSec, task.id]);

  useEffect(() => {
    if (suspended) setPlaying(false);
  }, [suspended]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !media.file) return;
    video.playbackRate = speed;
    video.loop = loop && !onAdvance && !range;
    if (comparingFirst || !playing) {
      video.pause?.();
      return;
    }
    // 浏览器拒绝有声自动播放时，允许用户直接点击播放。
    void video.play?.()?.catch(error => {
      if (error.name === "NotAllowedError" && videoRef.current === video) setPlaying(false);
    });
  }, [comparingFirst, loop, media.file, playing, speed, Boolean(onAdvance), Boolean(range)]);

  function detectAudio(video: HTMLVideoElement & {
    audioTracks?: { length: number };
    mozHasAudio?: boolean;
    webkitAudioDecodedByteCount?: number;
  }) {
    // 部分浏览器只提供已解码字节数，零字节不能证明没有音轨。
    if (hasAudio) return;
    if (video.webkitAudioDecodedByteCount || video.mozHasAudio || video.audioTracks?.length) {
      onAudioChange(true);
      return;
    }
    if (hasAudio === undefined && (video.audioTracks || video.mozHasAudio === false)) onAudioChange(false);
  }

  const seekTo = useCallback((nextSec: number) => {
    const clamped = Math.max(0, Math.min(duration, Number(nextSec.toFixed(3))));
    setCurrentSec(clamped);
    if (videoRef.current) videoRef.current.currentTime = clamped;
  }, [duration]);

  const togglePlay = useCallback(() => {
    setComparingFirst(false);
    setFineStepping(false);
    setPlaying(prev => {
      if (!prev && currentSec >= duration) seekTo(0);
      return !prev;
    });
  }, [currentSec, duration, seekTo]);

  useImperativeHandle(transport, () => ({
    video: () => videoRef.current,
    pause: () => setPlaying(false),
    seek: seekTo,
    toggle: togglePlay,
  }), [seekTo, togglePlay]);

  const stepFrame = useCallback((direction: -1 | 1) => {
    setComparingFirst(false);
    setPlaying(false);
    setFineStepping(true);
    seekTo(currentSec + direction * FRAME_STEP_SEC);
  }, [currentSec, seekTo]);

  const extractCurrentDataUrl = useCallback(() => {
    const video = videoRef.current;
    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL("image/png");
      }
    }
    return poster.file?.url ?? task.firstFrame?.url ?? "";
  }, [poster.file?.url, task.firstFrame?.url]);

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key.toLowerCase() === "m") {
      event.preventDefault();
      setMuted(prev => !prev);
      return;
    }
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
    if (event.target instanceof HTMLButtonElement && event.code === "Space") return;
    if (event.code === "Space") {
      event.preventDefault();
      togglePlay();
      return;
    }
    if (event.key === "," || event.key === "，") {
      event.preventDefault();
      stepFrame(-1);
      return;
    }
    if (event.key === "." || event.key === "。") {
      event.preventDefault();
      stepFrame(1);
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setFineStepping(false);
      seekTo(currentSec - 0.5);
      return;
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      setFineStepping(false);
      seekTo(currentSec + 0.5);
    }
  }

  function toggleFullscreen() {
    const el = stageRef.current;
    if (!el) return;
    if (document.fullscreenElement === el) {
      void document.exitFullscreen?.();
      return;
    }
    void el.requestFullscreen?.();
  }

  const playProgress = Math.min(1, currentSec / duration);
  const canCapture = Boolean(media.file || poster.file || task.firstFrame?.url);

  return (
    <div
      ref={stageRef}
      className="video-stage"
      tabIndex={0}
      role="group"
      aria-label="视频播放舞台"
      aria-keyshortcuts="Space ArrowLeft ArrowRight"
      onKeyDown={handleKeyDown}
    >
      <div className="video-stage-viewport" data-aspect={task.aspectRatio}>
        {comparingFirst && task.firstFrame ? (
          <div className="video-stage-fallback">
            <img src={task.firstFrame.url} alt={`来源首帧：${task.firstFrame.label}`} />
          </div>
        ) : media.error ? (
          <div className="video-stage-error">
            <p role="alert">{media.error}</p>
            <button type="button" onClick={media.retry}>重新加载视频</button>
          </div>
        ) : media.file ? (
          <video
            ref={videoRef}
            muted={muted}
            src={media.file.url}
            poster={poster.file?.url}
            playsInline
            className="video-stage-canvas"
            onLoadedMetadata={event => {
              detectAudio(event.currentTarget);
              const nextDuration = event.currentTarget.duration;
              if (Number.isFinite(nextDuration) && nextDuration > 0) {
                setDuration(nextDuration);
                onProgress?.(0, nextDuration);
              }
            }}
            onTimeUpdate={event => {
              detectAudio(event.currentTarget);
              const time = event.currentTarget.currentTime;
              setCurrentSec(time);
              onProgress?.(time, duration);
              if (playing && range && (time >= range[1] || time < range[0] - 0.05)) {
                if (time >= range[1] && !loop) setPlaying(false);
                seekTo(range[0]);
              }
            }}
            onEnded={event => {
              if (onAdvance) return onAdvance();
              if (loop && range) {
                seekTo(range[0]);
                void event.currentTarget.play().catch(() => setPlaying(false));
                return;
              }
              if (!loop) setPlaying(false);
            }}
          />
        ) : (
          <p className="video-stage-loading" role="status">正在读取视频…</p>
        )}

        {!comparingFirst && media.file && (
          <button
            type="button"
            className="video-stage-overlay-play"
            aria-label={playing ? "暂停视频" : "播放视频"}
            onClick={togglePlay}
          >
            {playing ? <Pause size={22} aria-hidden="true" /> : <Play size={22} aria-hidden="true" />}
          </button>
        )}

        {overlay}
        <div className="video-stage-badges">
          <span>{comparingFirst ? "来源首帧对比" : `${task.resolution} · ${task.aspectRatio}`}</span>
          {hasAudio && !muted && playing && !comparingFirst && (
            <span className="video-audio-live" aria-label="音频播放中">
              <i /><i /><i />
            </span>
          )}
        </div>

        {task.firstFrame && (
          <button
            type="button"
            className={`video-stage-compare-btn${comparingFirst ? " is-active" : ""}`}
            aria-pressed={comparingFirst}
            onClick={() => {
              setComparingFirst(prev => !prev);
              setPlaying(false);
            }}
          >
            <SplitSquareHorizontal size={13} aria-hidden="true" />
            {comparingFirst ? "返回视频" : "对比原首帧"}
          </button>
        )}
      </div>

      <div className="video-stage-controls">
        <button
          type="button"
          className="video-stage-btn"
          aria-label="上一帧"
          aria-keyshortcuts=","
          title="上一帧 (,)"
          onClick={() => stepFrame(-1)}
        >
          <ChevronLeft size={15} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="video-stage-btn"
          aria-label={playing && !comparingFirst ? "暂停" : "播放"}
          onClick={togglePlay}
        >
          {playing && !comparingFirst ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
        </button>

        <button
          type="button"
          className="video-stage-btn"
          aria-label="下一帧"
          aria-keyshortcuts="."
          title="下一帧 (.)"
          onClick={() => stepFrame(1)}
        >
          <ChevronRight size={15} aria-hidden="true" />
        </button>

        <span className="video-stage-time" aria-live="off">
          {formatStageTime(currentSec, fineStepping)} / {formatStageTime(duration, fineStepping)}
        </span>

        <div className="video-stage-timeline">
          {waveformBars.length > 0 && (
            <div
              className={`video-stage-waveform${muted ? " is-muted" : ""}`}
              aria-label="音频波形时间轴"
            >
              {waveformBars.map((height, idx) => (
                <i
                  key={idx}
                  data-played={idx / waveformBars.length <= playProgress ? "true" : undefined}
                  style={{ height: `${Math.round(height * 100)}%` }}
                />
              ))}
            </div>
          )}
          <input
            type="range"
            className="video-stage-scrubber"
            aria-label="播放进度"
            min={0}
            max={duration}
            step={0.05}
            value={currentSec}
            onChange={event => {
              setComparingFirst(false);
              setFineStepping(false);
              seekTo(Number(event.target.value));
            }}
          />
        </div>

        <button
          type="button"
          className="video-stage-btn"
          aria-label={`播放倍速 ${speed}x`}
          title="切换播放倍速"
          onClick={() => setSpeedIndex(index => (index + 1) % SPEEDS.length)}
        >
          {speed}x
        </button>

        <button
          type="button"
          className={`video-stage-btn${loop ? " is-active" : ""}`}
          aria-pressed={loop}
          aria-label={loop ? "关闭循环播放" : "开启循环播放"}
          title="循环播放"
          disabled={Boolean(onAdvance)}
            onClick={() => setLoop(prev => !prev)}
        >
          <Repeat size={14} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="video-stage-btn"
          aria-label={muted ? "取消静音" : "静音"}
          aria-keyshortcuts="M"
          title={muted ? "取消静音 (M)" : "静音 (M)"}
          onClick={() => setMuted(prev => !prev)}
        >
          {muted ? <VolumeX size={15} aria-hidden="true" /> : <Volume2 size={15} aria-hidden="true" />}
        </button>

        {onSaveFrame && canCapture && (
          <button
            type="button"
            className="video-stage-btn"
            aria-label="截取当前帧存图"
            title="截取当前帧用于续拍"
            onClick={() => {
              const url = extractCurrentDataUrl();
              if (url) onSaveFrame(url, currentSec);
            }}
          >
            <Camera size={14} aria-hidden="true" />
          </button>
        )}

        {onDownloadFrame && canCapture && (
          <button
            type="button"
            className="video-stage-btn"
            aria-label="导出当前帧图片"
            title="导出当前帧图片"
            onClick={() => {
              const url = extractCurrentDataUrl();
              if (url) onDownloadFrame(url, currentSec);
            }}
          >
            <ImageIcon size={14} aria-hidden="true" />
          </button>
        )}

        <button
          type="button"
          className="video-stage-btn"
          aria-label="全屏播放"
          title="全屏播放"
          onClick={toggleFullscreen}
        >
          <Maximize2 size={14} aria-hidden="true" />
        </button>
      </div>

      {task.firstFrame && task.lastFrame && (
        <div className="video-stage-keyframes" aria-label="首尾帧快捷定位">
          <button
            type="button"
            onClick={() => {
              setComparingFirst(false);
              setFineStepping(false);
              seekTo(0);
            }}
          >
            首帧 00:00
          </button>
          <button
            type="button"
            onClick={() => {
              setComparingFirst(false);
              setFineStepping(false);
              seekTo(duration);
            }}
          >
            尾帧 {formatTimecode(duration)}
          </button>
        </div>
      )}
    </div>
  );
}
