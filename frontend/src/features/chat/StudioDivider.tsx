import { useLayoutEffect, useRef, useState } from "react";
import { readStorageItem, writeStorageItem } from "../../storage";

const key = "tuantuan:studio-split";

/** 直接更新容器比例，拖动时不触发整个编辑器重新渲染。 */
export function StudioDivider() {
  const bar = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  const [ratio, setRatio] = useState(() => Number(readStorageItem(key)) || 50);
  useLayoutEffect(() => {
    const canvas = bar.current!.parentElement!;
    canvas.style.setProperty("--studio-ratio", ratio + "%");
    const observer = new ResizeObserver(() => setStacked(getComputedStyle(canvas).flexDirection === "column"));
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      canvas.style.removeProperty("--studio-ratio");
    };
  }, []);
  function resize(value: number, save: boolean) {
    const next = Math.max(28, Math.min(72, Math.round(value)));
    bar.current!.parentElement!.style.setProperty("--studio-ratio", next + "%");
    setRatio(next);
    if (save) writeStorageItem(key, String(next));
  }
  return <div ref={bar} className="studio-divider" role="separator" tabIndex={0} aria-label="调整代码预览比例"
    aria-valuemin={28} aria-valuemax={72} aria-valuenow={ratio} aria-orientation={stacked ? "horizontal" : "vertical"}
    onDoubleClick={() => resize(50, true)}
    onKeyDown={e => {
      const value = { ArrowUp: ratio - 4, ArrowLeft: ratio - 4, ArrowRight: ratio + 4, ArrowDown: ratio + 4, Home: 28, End: 72 }[e.key];
      if (value === undefined) return;
      e.preventDefault();
      resize(value, true);
    }}
    onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
    onPointerMove={e => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const box = e.currentTarget.parentElement!.getBoundingClientRect();
      resize(100 * (stacked ? (e.clientY - box.top) / box.height : (e.clientX - box.left) / box.width), false);
    }}
    onPointerUp={() => resize(ratio, true)} />;
}
