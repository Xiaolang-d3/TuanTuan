import { Search } from "lucide-react";
import { useState } from "react";
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from "../../components/ui/combobox";
import { appRouteHash, type SettingsPage } from "../../routing";
import { settingsSections } from "./settingsSections";

/** 可搜索的设置项。`heading` 是页面上对应分组或设置行的标题，跳转后据此定位；省略时停在分区顶部。 */
const entries: { page: SettingsPage; name: string; heading?: string; keywords?: string }[] = [
  { page: "general", name: "主题", heading: "主题", keywords: "深色 浅色 外观" },
  { page: "general", name: "图片生成动画", heading: "图片生成动画", keywords: "个性化" },
  { page: "general", name: "联网搜索", heading: "联网搜索", keywords: "网站 时间范围" },
  { page: "general", name: "新对话默认内核", heading: "新对话默认内核", keywords: "agent 智能体" },
  { page: "model", name: "模型服务与默认模型", keywords: "api key 密钥 服务地址 添加服务" },
  { page: "runs", name: "Agent 运行记录", heading: "运行记录", keywords: "任务 失败 token" },
  { page: "extensions", name: "技能、插件与 MCP", keywords: "扩展" },
  { page: "channels", name: "微信连接", heading: "微信", keywords: "绑定 扫码 消息" },
  { page: "memory", name: "跨会话记忆开关", heading: "跨会话记忆" },
  { page: "memory", name: "显式规则", heading: "显式规则", keywords: "偏好 指令" },
  { page: "memory", name: "清除记忆", heading: "隐私与数据", keywords: "删除 隐私" },
  { page: "account", name: "昵称与头像", heading: "账号信息", keywords: "邮箱 账号信息" },
  { page: "account", name: "修改密码", heading: "修改密码", keywords: "登录" },
  { page: "account", name: "邮箱验证码登录", heading: "邮箱验证码登录", keywords: "otp" },
  { page: "account", name: "QQ 登录", heading: "QQ 登录" },
  { page: "account", name: "活跃设备与会话", heading: "活跃设备与会话", keywords: "下线 退出" }
];

type Entry = (typeof entries)[number];

/** 页面内容异步加载，等目标分区里出现该标题后滚动过去；超时后停在分区顶部。 */
function revealHeading(page: SettingsPage, heading: string) {
  // 改地址后页面尚未切换，限定目标分区，避免命中当前页的同名项。
  const find = () => [...document.querySelectorAll<HTMLElement>(`.settings-workspace.settings-${page} .settings-main :is(h2, .setting-row-copy label, .setting-row-copy strong)`)]
    .find((element) => element.textContent === heading);
  const show = (element: HTMLElement) => {
    const target = element.closest<HTMLElement>(".setting-row, .settings-group") ?? element;
    target.scrollIntoView?.({ block: "center" });
    target.classList.add("settings-highlight");
    window.setTimeout(() => target.classList.remove("settings-highlight"), 1600);
  };
  const existing = find();
  if (existing) return show(existing);
  const observer = new MutationObserver(() => {
    const element = find();
    if (!element) return;
    observer.disconnect();
    show(element);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  window.setTimeout(() => observer.disconnect(), 4000);
}

/** 设置项搜索：按名称、分区和关键词匹配，选中后跳到分区并定位到该项。 */
export function SettingsSearch() {
  const [query, setQuery] = useState("");
  return (
    <Combobox<Entry>
      items={entries}
      value={null}
      inputValue={query}
      onInputValueChange={setQuery}
      itemToStringLabel={(entry) => entry.name}
      filter={(entry, text) => `${entry.name} ${settingsSections[entry.page].title} ${entry.keywords ?? ""}`.toLowerCase().includes(text.trim().toLowerCase())}
      onValueChange={(entry) => {
        if (!entry) return;
        setQuery("");
        window.location.hash = appRouteHash({ section: "settings", page: entry.page });
        if (entry.heading) revealHeading(entry.page, entry.heading);
      }}
    >
      <div className="settings-search">
        <Search size={15} aria-hidden="true" />
        <ComboboxInput aria-label="搜索设置" placeholder="搜索设置" />
      </div>
      <ComboboxContent className="settings-search-popup">
        <ComboboxEmpty>没有匹配的设置项</ComboboxEmpty>
        <ComboboxList>
          {(entry: Entry) => (
            <ComboboxItem key={`${entry.page}:${entry.name}`} value={entry}>
              <span>{entry.name}</span><small>{settingsSections[entry.page].title}</small>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
