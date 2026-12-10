import { LoaderCircle } from "lucide-react";
import "./page-loading.css";

/**
 * 渲染页面或区域加载中的骨架提示。
 *
 * @param label 加载提示文案。
 * @param fullScreen 是否占满整个视口并居中显示，用于应用启动与认证过渡阶段。
 */
export function PageLoading({ label, fullScreen = false }: { label: string; fullScreen?: boolean }) {
  return (
    <div className={fullScreen ? "page-loading is-fullscreen" : "page-loading"} role="status" aria-live="polite">
      <div className="page-loading-copy">
        <LoaderCircle className="spinning" size={18} />
        <span>{label}</span>
      </div>
      <div className="page-loading-skeleton" aria-hidden="true">
        <i /><i /><i />
      </div>
    </div>
  );
}
