import { Toast } from "@base-ui/react/toast";
import { CheckCircle2, LoaderCircle, TriangleAlert, X } from "lucide-react";
import { createContext } from "react";

/** 由 App 按登录会话创建，子页面可向同一个通知区发送带操作的提示。 */
export const Feedback = createContext<ReturnType<typeof Toast.createToastManager<object>> | null>(null);

/** 在共享 Toast.Provider 内显示通知，悬停或键盘聚焦时暂停倒计时。 */
export function FeedbackViewport() {
  const { toasts } = Toast.useToastManager<object>();
  return <Toast.Viewport className="feedback-stack" aria-label="操作提示">
    {toasts.map(toast => {
      const failed = toast.type === "error";
      const busy = toast.type === "loading";
      const Icon = failed ? TriangleAlert : busy ? LoaderCircle : CheckCircle2;
      return <Toast.Root key={toast.id} toast={toast} swipeDirection="right"
        className={failed ? "global-error-toast" : "global-notice-toast"}>
        <Icon className={busy ? "spinning" : ""} size={17} aria-hidden="true" />
        <Toast.Title />
        {toast.actionProps && <Toast.Action />}
        <Toast.Close aria-hidden={false} aria-label={failed ? "关闭错误提示" : "关闭提示"}><X size={15} /></Toast.Close>
      </Toast.Root>;
    })}
  </Toast.Viewport>;
}
