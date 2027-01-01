import { Activity, Blocks, Brain, Cpu, MessageCircle, Settings2, ShieldCheck, type LucideIcon } from "lucide-react";
import type { SettingsPage } from "../../routing";

/** 设置分区的标题、页面说明与图标，按导航顺序排列；导航、页面标题和文档标题共用。 */
export const settingsSections: Record<SettingsPage, { title: string; description: string; icon: LucideIcon }> = {
  general: { title: "通用", description: "外观、对话默认行为和常用偏好，修改后立即生效。", icon: Settings2 },
  model: { title: "模型", description: "连接模型服务，选择对话、图片和视频使用的模型。", icon: Cpu },
  runs: { title: "运行记录", description: "查看 Agent 任务、工具使用和异常原因。", icon: Activity },
  extensions: { title: "扩展", description: "管理技能、插件与 MCP，预览新的工作方式。", icon: Blocks },
  channels: { title: "消息渠道", description: "连接微信，在手机上向团团派任务，回到同一个会话查看回答。", icon: MessageCircle },
  memory: { title: "记忆", description: "团团会把对话中提到的事实与偏好保存在本机，并在相关对话中引用；可随时关闭或清除。", icon: Brain },
  account: { title: "账号与安全", description: "管理昵称、头像、登录方式、密码和已登录的设备。", icon: ShieldCheck }
};

export const settingsPages = Object.keys(settingsSections) as SettingsPage[];
