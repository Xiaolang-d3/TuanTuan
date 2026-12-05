import { useEffect, useRef } from "react";
import { useImageProgressStyle, type ImageProgressStyle } from "../personalization/imageProgressStyle";
import "./image-generation-progress.css";

const WIDTH = 320;
const HEIGHT = 240;
const ROWS = 22;

/** 画一帧山脊光线：由后向前逐行绘制，每行先用底色填充下方区域遮住后排，再描亮边，前排更亮更高。 */
function paintRidges(ctx: CanvasRenderingContext2D, seconds: number) {
  ctx.fillStyle = "#14141b";
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  for (let row = 0; row < ROWS; row++) {
    const depth = row / (ROWS - 1);
    const baseline = HEIGHT * (0.3 + 0.62 * depth);
    const amplitude = HEIGHT * (0.05 + 0.12 * depth);
    const alpha = 0.15 + 0.85 * depth * depth;
    const stroke = ctx.createLinearGradient(0, 0, WIDTH, 0);
    stroke.addColorStop(0, `rgba(139,92,246,${alpha})`);
    stroke.addColorStop(0.5, `rgba(236,108,176,${alpha})`);
    stroke.addColorStop(1, `rgba(34,211,238,${alpha})`);
    ctx.beginPath();
    for (let x = 0; x <= WIDTH; x += 3) {
      // 两端用正弦包络压平，让光线从边缘自然收拢。
      const envelope = Math.sin((x / WIDTH) * Math.PI) ** 1.4;
      const wave = Math.sin(x * 0.035 + seconds * 0.9 + row * 0.55) * 0.55 + Math.sin(x * 0.08 - seconds * 0.7 + row * 1.3) * 0.3 + Math.sin(x * 0.017 + seconds * 0.4 - row * 0.2) * 0.5;
      const y = baseline - wave * amplitude * envelope;
      if (x) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    ctx.lineTo(WIDTH, HEIGHT);
    ctx.lineTo(0, HEIGHT);
    ctx.closePath();
    ctx.fillStyle = "#14141b";
    ctx.fill();
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = stroke;
    ctx.stroke();
  }
}

const ICON = <svg className="image-generation-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
  <rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="9" cy="10" r="1.6" /><path d="m4 18 5.5-5.5 4 4L16 14l4 4" />
</svg>;

/** 每种样式包含的叠加层：山脊、柔光、网格与扫描光带、图标（居中或在上方）。 */
const LAYERS: Record<ImageProgressStyle, { waterfall?: true; ridge?: true; glow?: true; scan?: true; icon?: "mid" | "top" }> = {
  waterfall: { waterfall: true },
  "ridge-glow": { ridge: true, glow: true },
  all: { ridge: true, glow: true, scan: true, icon: "top" },
  glow: { glow: true },
  scan: { scan: true, icon: "mid" },
  icon: { icon: "mid" }
};

/**
 * 图片生成中的占位动画：深色面板内按个性化设置叠加山脊光线、柔光、扫描网格与图标，外圈两道光束环绕；无文字。
 * @param variant 指定样式用于设置页预览；预览不是状态提示，对辅助技术隐藏。省略时使用用户保存的样式。
 * @param statusLabel 向辅助技术说明等待阶段，默认为正在生成图片。
 */
export function ImageGenerationProgress({ variant, statusLabel = "正在生成图片" }: { variant?: ImageProgressStyle; statusLabel?: string }) {
  const saved = useImageProgressStyle();
  const style = variant ?? saved;
  const layers = LAYERS[style];
  const canvas = useRef<HTMLCanvasElement>(null);
  const ridge = Boolean(layers.ridge);
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    // jsdom 等没有 canvas 的环境、或未启用山脊层时直接跳过绘制。
    if (!ctx) return;
    ctx.scale(2, 2);
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      paintRidges(ctx, 3);
      return;
    }
    const start = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      paintRidges(ctx, (now - start) / 1000);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [ridge]);
  return <div className={`image-generation-progress is-${style}`} {...(variant ? { "aria-hidden": true } : { role: "status", "aria-label": statusLabel, "aria-live": "polite" as const })}>
    {layers.waterfall ? <div className="image-generation-waterfall" aria-hidden="true" /> : null}
    {ridge ? <canvas ref={canvas} className="image-generation-ridge" width={WIDTH * 2} height={HEIGHT * 2} aria-hidden="true" /> : null}
    {layers.glow ? <div className="image-generation-glow" aria-hidden="true"><i /><i /><i /></div> : null}
    {layers.scan ? <div className="image-generation-sweep" aria-hidden="true"><div className="image-generation-grid" /><div className="image-generation-scan" /></div> : null}
    {layers.icon ? <div className={`image-generation-icon-slot is-${layers.icon}`}>{ICON}</div> : null}
    {layers.glow ? <div className="image-generation-grain" aria-hidden="true" /> : null}
    <div className="image-generation-edge" aria-hidden="true">
      <span className="is-halo"><i /><i /></span>
      <span><i /><i /></span>
    </div>
  </div>;
}
