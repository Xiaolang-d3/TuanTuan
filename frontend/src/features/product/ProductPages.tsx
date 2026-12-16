import type { StudioConnection } from "./ImageWorkspacePage";
import { VideoWorkspacePage, type VideoPageActions } from "./VideoWorkspacePage";
export { WorksPage } from "./WorksPage";

export type ProductPageProps = StudioConnection & VideoPageActions;

/** 视频创作页面入口，连接当前登录会话的真实模型与素材接口。 */
export function VideoPage(props: ProductPageProps) {
  return <VideoWorkspacePage {...props} />;
}
