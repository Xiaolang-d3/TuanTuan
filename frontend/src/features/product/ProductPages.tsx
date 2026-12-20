import { MessageCircle, Settings, Video } from "lucide-react";
import { lazy, type ReactNode } from "react";
import type { createApiClient } from "../../api/client";
import "./product-pages.css";

export type ProductPageProps = {
  onOpenChat: () => void;
  onOpenLibrary: () => void;
  onOpenSettings: () => void;
};

type PageProps = ProductPageProps & {
  apiBase: string;
  accessToken: string;
  fetchJson: ReturnType<typeof createApiClient>;
  ready: boolean;
  active?: boolean;
};

function Page({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return <section className="product-page" aria-label={title}>
    <div className="product-page-content"><div className="product-page-icon" aria-hidden="true">{icon}</div><h1>{title}</h1>{children}</div>
  </section>;
}

const VideoWorkspace = lazy(() => import("./VideoWorkspace").then(module => ({ default: module.VideoWorkspace })));

export function VideoPage(props: PageProps) {
  return <VideoWorkspace apiBase={props.apiBase} accessToken={props.accessToken} fetchJson={props.fetchJson} ready={props.ready} active={props.active} onOpenSettings={props.onOpenSettings} />;
}

export function VideoFallbackPage({ onOpenChat, onOpenSettings }: ProductPageProps) {
  return <Page title="视频" icon={<Video size={24} />}>
    <p className="product-page-lead">视频工作台正在加载。</p>
    <div className="product-page-details"><h2>准备开始</h2><p>连接完成后，你可以在这里创建镜头、生成视频并管理任务。</p></div>
    <div className="product-page-actions"><button className="product-page-primary" type="button" onClick={onOpenChat}><MessageCircle size={16} aria-hidden="true" />返回对话</button><button type="button" onClick={onOpenSettings}><Settings size={16} aria-hidden="true" />打开设置</button></div>
  </Page>;
}

export { WorksPage } from "./WorksPage";
