import { useMemo } from "react";
import type { StudioConnection } from "./ImageWorkspacePage";
import { createVideoStudioApi } from "./videoStudioApi";
import { VideoWorkspace } from "./VideoWorkspace";

export type VideoPageActions = {
  accountKey?: string | number;
  initialTaskId?: string;
  onOpenSettings: () => void;
  onOpenWorks?: () => void;
  onOpenChat: () => void;
  onOpenLibrary: () => void;
};

/**
 * 视频创作工作台路由页面，连接当前登录会话的真实 API 客户端。
 * @param props 服务连接信息与导航回调。
 */
export function VideoWorkspacePage({
  apiBase,
  accessToken,
  fetchJson,
  ready,
  active = true,
  ...actions
}: StudioConnection & VideoPageActions) {
  const api = useMemo(
    () => createVideoStudioApi(apiBase, accessToken, fetchJson),
    [apiBase, accessToken, fetchJson],
  );
  return (
    <VideoWorkspace
      key={actions.accountKey}
      initialView="create"
      {...actions}
      api={api}
      enabled={ready && active && Boolean(accessToken)}
    />
  );
}
