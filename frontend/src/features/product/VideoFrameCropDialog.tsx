import { useRef, useState } from "react";
import { Crop, RotateCcw } from "lucide-react";
import { StudioDialog } from "./StudioMedia";
import type { VideoAspectRatio, VideoFrameRef } from "./videoStudioApi";

function targetDimensions(ratio: VideoAspectRatio): { width: number; height: number } {
  if (ratio === "9:16") return { width: 720, height: 1280 };
  if (ratio === "1:1") return { width: 960, height: 960 };
  return { width: 1280, height: 720 };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

type VideoFrameCropDialogProps = {
  frame: VideoFrameRef;
  targetAspectRatio: VideoAspectRatio;
  onApply: (cropped: VideoFrameRef) => void;
  onClose: () => void;
};

/**
 * 首帧构图裁剪与安全区预检弹窗：支持拖拽/滑块调整缩放和焦点，并在目标画幅下预览 85% 安全区。
 * @param props 原始参考帧、目标画幅与确认/关闭回调。
 */
export function VideoFrameCropDialog({
  frame,
  targetAspectRatio,
  onApply,
  onClose,
}: VideoFrameCropDialogProps) {
  const imgRef = useRef<HTMLImageElement>(null);
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

  const [zoom, setZoom] = useState(1);
  const [offsetX, setOffsetX] = useState(0);
  const [offsetY, setOffsetY] = useState(0);

  const dims = targetDimensions(targetAspectRatio);

  function handlePointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { x: event.clientX, y: event.clientY, ox: offsetX, oy: offsetY };
  }

  function handlePointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const start = dragRef.current;
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    setOffsetX(Math.round(clamp(start.ox - dx * 0.45, -100, 100)));
    setOffsetY(Math.round(clamp(start.oy - dy * 0.45, -100, 100)));
  }

  function handlePointerUp() {
    dragRef.current = null;
  }

  function applyCrop() {
    let outputUrl = frame.url;
    const img = imgRef.current;
    const canvas = document.createElement("canvas");
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext("2d");

    if (ctx && img && img.complete && img.naturalWidth > 0) {
      const boxRatio = dims.width / dims.height;
      const imgRatio = img.naturalWidth / img.naturalHeight;
      const baseW = imgRatio > boxRatio ? dims.height * imgRatio : dims.width;
      const baseH = imgRatio > boxRatio ? dims.height : dims.width / imgRatio;
      const drawW = baseW * zoom;
      const drawH = baseH * zoom;
      const overflowX = Math.max(0, drawW - dims.width);
      const overflowY = Math.max(0, drawH - dims.height);
      const shiftX = -overflowX / 2 - (offsetX / 100) * (overflowX / 2 + dims.width * 0.08);
      const shiftY = -overflowY / 2 - (offsetY / 100) * (overflowY / 2 + dims.height * 0.08);
      ctx.fillStyle = "#0e1116";
      ctx.fillRect(0, 0, dims.width, dims.height);
      ctx.drawImage(img, shiftX, shiftY, drawW, drawH);
      outputUrl = canvas.toDataURL("image/png");
    }

    const cleanLabel = frame.label.replace(/（已裁剪[^）]*）$/, "");
    onApply({
      id: `crop-${frame.id}-${Date.now()}`,
      label: `${cleanLabel}（已裁剪 ${targetAspectRatio}）`,
      url: outputUrl,
      width: dims.width,
      height: dims.height,
      source: frame.source,
    });
  }

  return (
    <StudioDialog title="裁剪构图与安全区预检" onClose={onClose}>
      <div className="video-crop-layout">
        <div className="video-crop-stage-wrap">
          <div
            className="video-crop-stage"
            data-aspect={targetAspectRatio}
            aria-label={`目标画幅 ${targetAspectRatio} 构图预览区，可拖拽调整画面位置`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          >
            <img
              ref={imgRef}
              src={frame.url}
              alt={frame.label}
              draggable={false}
              style={{
                objectPosition: `${50 + offsetX * 0.5}% ${50 + offsetY * 0.5}%`,
                transform: `scale(${zoom})`,
              }}
            />
            <div className="video-crop-thirds" aria-hidden="true">
              <span /><span /><span /><span />
            </div>
            <div className="video-crop-safezone" aria-hidden="true">
              <span>85% 主体安全区</span>
            </div>
          </div>
          <p className="studio-muted">
            目标画幅 <strong>{targetAspectRatio}</strong>（{dims.width} × {dims.height}），拖拽画面或调节右侧滑块以保留核心主体。
          </p>
        </div>

        <div className="video-crop-controls">
          <label>
            <span>画面缩放（{zoom.toFixed(2)}x）</span>
            <input
              type="range"
              aria-label="画面缩放"
              min={1}
              max={2}
              step={0.05}
              value={zoom}
              onChange={event => setZoom(Number(event.target.value))}
            />
          </label>

          <label>
            <span>水平焦点（{offsetX}%）</span>
            <input
              type="range"
              aria-label="水平焦点"
              min={-100}
              max={100}
              step={5}
              value={offsetX}
              onChange={event => setOffsetX(Number(event.target.value))}
            />
          </label>

          <label>
            <span>垂直焦点（{offsetY}%）</span>
            <input
              type="range"
              aria-label="垂直焦点"
              min={-100}
              max={100}
              step={5}
              value={offsetY}
              onChange={event => setOffsetY(Number(event.target.value))}
            />
          </label>

          <div className="studio-actions">
            <button
              type="button"
              onClick={() => {
                setZoom(1);
                setOffsetX(0);
                setOffsetY(0);
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />重置构图
            </button>
            <button type="button" onClick={onClose}>取消</button>
            <button type="button" className="studio-primary" onClick={applyCrop}>
              <Crop size={14} aria-hidden="true" />应用裁剪
            </button>
          </div>
        </div>
      </div>
    </StudioDialog>
  );
}
