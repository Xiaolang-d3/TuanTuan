import type { ViewKey } from "./types";

export const productIntroHash = "#/about";
export const privacyPolicyHash = "#/privacy";
export const publicFeedbackUrl = "https://github.com/Xiaolang-d3/TuanTuan/issues/new/choose";

/** 判断地址是否指向公开产品页，包括隐私说明等带查询参数的入口。 */
export function isProductIntroHash(hash: string): boolean {
  return hash.split("?")[0].replace(/\/+$/, "") === productIntroHash;
}

/** 判断地址是否为独立隐私政策，兼容登录页曾使用的旧链接。 */
export function isPrivacyPolicyHash(hash: string): boolean {
  return hash.split("?")[0].replace(/\/+$/, "") === privacyPolicyHash || hash === `${productIntroHash}?section=privacy`;
}

/** 判断地址是否为无需登录的产品介绍或隐私政策。 */
export function isPublicEntryHash(hash: string): boolean {
  return isProductIntroHash(hash) || isPrivacyPolicyHash(hash);
}

export type SettingsPage = "overview" | "account" | "model" | "agent" | "appearance" | "channels" | "extensions" | "memory" | "personalization";

export type AppRoute =
  | { section: "dashboard"; page?: "records" }
  | { section: "chat"; conversationId?: number; page?: "projects"; projectId?: string; startProjectChat?: boolean }
  | { section: "files" }
  | { section: "works"; work?: string }
  | { section: "skills" }
  | { section: "images"; taskId?: string }
  | { section: "video"; jobId?: string }
  | { section: "settings"; page: "model"; purpose?: "image" | "video" }
  | { section: "settings"; page: "extensions"; activityJobId?: string }
  | { section: "settings"; page: Exclude<SettingsPage, "model" | "extensions"> };

/** 将一级视图键转换为规范的应用路由对象。 */
export function routeForSection(section: ViewKey): AppRoute {
  if (section === "settings") return { section, page: "overview" };
  if (section === "chat") return { section };
  if (section === "history") return { section: "dashboard", page: "records" };
  if (section === "projects") return { section: "chat", page: "projects" };
  if (section === "files") return { section: "files" };
  if (section === "works") return { section: "works" };
  if (section === "images" || section === "skills") return { section };
  if (section === "video") return { section };
  return { section: "dashboard" };
}

/** 解析浏览器 hash 为应用路由；未知或已废弃的子路径返回 null。 */
export function parseAppHash(hash: string): AppRoute | null {
  const value = hash.replace(/^#/, "");
  const [rawPath, query] = value.split("?", 2);
  const path = rawPath.replace(/^\//, "").replace(/\/$/, "");
  if (path === "history" || path === "home/records") return { section: "dashboard", page: "records" };
  if (path === "home" || path === "dashboard") return { section: "dashboard" };
  if (path === "files" || path === "resources" || path === "resources/files" || path === "library" || path === "chat/library" || path === "settings/library") {
    return { section: "files" };
  }
  if (path === "works" || path === "resources/works") {
    const work = new URLSearchParams(query).get("work");
    return work ? { section: "works", work } : { section: "works" };
  }
  if (path === "chat") return { section: "chat" };
  if (path === "skills") return { section: "skills" };
  if (path === "projects" || path === "chat/projects") {
    const params = new URLSearchParams(query);
    const projectId = params.get("id");
    return projectId
      ? { section: "chat", page: "projects", projectId, ...(params.get("new") === "1" ? { startProjectChat: true } : {}) }
      : { section: "chat", page: "projects" };
  }
  if (path === "images") {
    const taskId = new URLSearchParams(query).get("task");
    return taskId ? { section: "images", taskId } : { section: "images" };
  }
  if (path === "video") {
    const jobId = new URLSearchParams(query).get("job");
    return jobId ? { section: "video", jobId } : { section: "video" };
  }
  const chatRoute = path.match(/^chat\/(\d+)$/);
  if (chatRoute) return { section: "chat", conversationId: Number(chatRoute[1]) };
  if (path === "settings" || path === "settings/overview") {
    return { section: "settings", page: "overview" };
  }
  if (path === "settings/model" || path === "settings/models") {
    const purpose = new URLSearchParams(query).get("purpose");
    if (purpose === "image" || purpose === "video") return { section: "settings", page: "model", purpose };
    return { section: "settings", page: "model" };
  }
  if (path === "settings/appearance") return { section: "settings", page: "appearance" };
  if (path === "settings/personalization") return { section: "settings", page: "personalization" };
  if (path === "settings/agent") return { section: "settings", page: "agent" };
  if (path === "settings/account") return { section: "settings", page: "account" };
  if (path === "settings/channels") return { section: "settings", page: "channels" };
  if (path === "settings/extensions") {
    const activityJobId = new URLSearchParams(query).get("job");
    return activityJobId ? { section: "settings", page: "extensions", activityJobId } : { section: "settings", page: "extensions" };
  }
  if (path === "settings/memory") return { section: "settings", page: "memory" };
  return null;
}

export function initialAppRoute(hash: string): AppRoute {
  return parseAppHash(hash) ?? { section: "dashboard" };
}

/** 将应用路由序列化为规范 hash 地址。 */
export function appRouteHash(route: AppRoute): string {
  if (route.section === "dashboard") return route.page === "records" ? "#/home/records" : "#/home";
  if (route.section === "chat") {
    if (route.page === "projects") return route.projectId
      ? `#/chat/projects?${new URLSearchParams({ id: route.projectId, ...(route.startProjectChat ? { new: "1" } : {}) })}`
      : "#/chat/projects";
    return route.conversationId ? `#/chat/${route.conversationId}` : "#/chat";
  }
  if (route.section === "files") return "#/files";
  if (route.section === "works") return route.work ? `#/works?${new URLSearchParams({ work: route.work })}` : "#/works";
  if (route.section === "skills") return "#/skills";
  if (route.section === "images") return route.taskId ? `#/images?${new URLSearchParams({ task: route.taskId })}` : "#/images";
  if (route.section === "video") return route.jobId ? `#/video?${new URLSearchParams({ job: route.jobId })}` : "#/video";
  if (route.page === "overview") return "#/settings";
  if (route.page === "model" && route.purpose) return `#/settings/model?purpose=${route.purpose}`;
  if (route.page === "extensions" && route.activityJobId) return `#/settings/extensions?${new URLSearchParams({ job: route.activityJobId })}`;
  return `#/settings/${route.page}`;
}
