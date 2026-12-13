import { LoaderCircle } from "lucide-react";
import "./page-loading.css";

/**
 * 渲染页面或区域加载中的骨架提示。
 *
 * @param label 加载提示文案。
 * @param layout 对应页面内容布局，默认使用简短文本占位。
 * @param fullScreen 是否占满整个视口并居中显示，用于应用启动与认证过渡阶段。
 */
export function PageLoading({ label, fullScreen = false, layout = "text" }: { label: string; fullScreen?: boolean; layout?: "text" | "gallery" | "rows" }) {
  return (
    <div className={fullScreen ? "page-loading is-fullscreen" : "page-loading"} data-layout={layout} role="status" aria-live="polite">
      <div className="page-loading-copy">
        <LoaderCircle className="spinning" size={18} />
        <span>{label}</span>
      </div>
      <div className="page-loading-skeleton" aria-hidden="true">
        {Array.from({ length: layout === "text" ? 3 : 8 }, (_, i) => <i key={i} />)}
      </div>
    </div>
  );
}
