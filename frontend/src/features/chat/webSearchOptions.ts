import type { ChatMessage, WebSearchOptions, WebSearchSourcePreference, WebSearchTopic } from "./types";
import type { AgentCapabilities } from "../../types";

export const webSearchTopicLabels: Record<WebSearchTopic, string> = { auto: "自动", general: "通用", news: "新闻", finance: "金融" };
/** 根据服务能力返回当前联网条件的首个限制；可用时返回空字符串。 */
export function webSearchConfigurationIssue(options: WebSearchOptions, capabilities?: AgentCapabilities["web_research"]): string {
  if (!options.enabled) return "";
  if (!capabilities?.supported_topics) return "尚未读取搜索服务能力，请重试";
  if (!capabilities.enabled) return "联网搜索尚未启用，请配置搜索服务";
  if (!capabilities.supported_topics.includes(options.topic)) return `当前搜索服务不支持${webSearchTopicLabels[options.topic]}类别，请修改搜索类别`;
  if (options.source_preference === "technical" && capabilities.supports_technical_preference !== true) return "当前搜索服务不支持优先技术资料，请改为不限来源";
  if (options.time_range && !capabilities.supports_time_range) return "当前搜索服务不支持时间范围，请选择不限";
  if (options.include_domains?.length && !capabilities.supports_include_domains) return "当前搜索服务不支持指定网站，请清空域名";
  return "";
}
export function defaultWebSearchOptions(): WebSearchOptions {
  return { version: 1, enabled: false, topic: "auto", source_preference: "none" };
}
export function isWebSearchTopic(value: unknown): value is WebSearchTopic {
  return value === "auto" || value === "general" || value === "news" || value === "finance";
}
export function isWebSearchSourcePreference(value: unknown): value is WebSearchSourcePreference {
  return value === "none" || value === "technical";
}
/** 读取持久化的联网条件，无法识别的记录不授予联网权限。 */
export function readWebSearchOptions(stored: WebSearchOptions | undefined): WebSearchOptions {
  if (stored && typeof stored === "object" && !Array.isArray(stored) && Object.keys(stored).every((key) => ["version", "enabled", "topic", "source_preference", "provider", "strategy", "time_range", "include_domains"].includes(key))
    && stored.version === 1 && typeof stored.enabled === "boolean" && isWebSearchTopic(stored.topic) && isWebSearchSourcePreference(stored.source_preference)
    && (stored.strategy === undefined || stored.strategy === "auto" || stored.strategy === "required")
    && (stored.time_range == null || ["day", "week", "month", "year"].includes(stored.time_range))
    && (stored.include_domains === undefined || (Array.isArray(stored.include_domains) && stored.include_domains.every(domain => typeof domain === "string" && domain.trim())))
    && (stored.provider === undefined || stored.provider === null || stored.provider === "tavily" || stored.provider === "agent_search")) {
    const { provider, ...options } = stored;
    return provider ? stored : options;
  }
  return defaultWebSearchOptions();
}

/** 优先恢复该轮完整条件；旧消息仅沿用原有授权。 */
export function webSearchOptionsFromMessage(message?: ChatMessage): WebSearchOptions {
  const payload = message?.payload;
  if (payload && "web_search_options" in payload) return readWebSearchOptions(payload.web_search_options);
  if (payload && (("web_search_topic" in payload && !isWebSearchTopic(payload.web_search_topic)) || ("web_search_source_preference" in payload && !isWebSearchSourcePreference(payload.web_search_source_preference)))) return defaultWebSearchOptions();
  const legacy = payload?.web_search_mode;
  if (legacy != null && legacy !== "auto" && legacy !== "general" && legacy !== "technical") return defaultWebSearchOptions();
  return readWebSearchOptions({ version: 1, enabled: payload?.web_search === true,
    ...(payload?.web_search_strategy !== undefined && { strategy: payload.web_search_strategy }),
    ...(payload?.web_search_time_range !== undefined && { time_range: payload.web_search_time_range }),
    ...(payload?.web_search_include_domains !== undefined && { include_domains: payload.web_search_include_domains }),
    topic: isWebSearchTopic(payload?.web_search_topic) ? payload.web_search_topic : legacy === "technical" || legacy === "general" ? "general" : "auto",
    source_preference: isWebSearchSourcePreference(payload?.web_search_source_preference) ? payload.web_search_source_preference : legacy === "technical" ? "technical" : "none" });
}
export function pendingWebSearchOptions(messages: ChatMessage[]): WebSearchOptions | null {
  const last = messages.at(-1);
  if (last?.role !== "assistant" || last.payload?.agent?.status !== "waiting_user") return null;
  return webSearchOptionsFromMessage([...messages.slice(0, -1)].reverse().find((message) => message.role === "user"));
}
