import { ArrowUpRight, Check, ChevronRight, FileText, Globe, Plus, Search } from "lucide-react";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { useMemo, useState, type ReactNode } from "react";
import { citationIndex, sourcePreview, type WebSource } from "../../features/chat/ChatMarkdown";
import { locatorLabel } from "../../features/chat/local-evidence";
import { webSourcesFromAgent } from "../../features/chat/MessagePresentation";
import type { AgentRunResult, ChatContextOptions, ChatMessage } from "../../features/chat/types";
import { ActionButton } from "../ui";
import "./context-sources.css";

type Source = {
  id: string; title: string; origin: string; url?: string; index?: number;
  label: string; text?: string; published?: string; cited?: boolean;
};

type ReferenceProps = {
  answer?: ChatMessage; conversationId?: number; options?: ChatContextOptions;
  change?: (next: ChatContextOptions, feedback: string) => void;
};

// 按正文节点匹配，避免把代码示例、图片或链接标题中的资料标记算作引用。
function inlineCitations(content: string, web: WebSource[]) {
  const cited = new Set<string>();
  const tree = fromMarkdown(content);
  const definitions = new Map(tree.children.flatMap(node => node.type === "definition" ? [[node.identifier, node.url] as const] : []));
  function visit(node: Nodes) {
    if (node.type === "link" || node.type === "linkReference") {
      const url = node.type === "link" ? node.url : definitions.get(node.identifier);
      const source = url && web[citationIndex(url, web)];
      if (source) cited.add(source.url);
      return;
    }
    if (node.type === "text") {
      for (const match of node.value.matchAll(/\[\[cite:(e_[0-9a-f]{32})\]\]/g)) cited.add(match[1]);
    }
    if ("children" in node) node.children.forEach(visit);
  }
  visit(tree);
  return cited;
}

function groupKey(source: Source) {
  if (!source.url) return source.id;
  // 只忽略版式差异和常见媒体署名，保留日期、数字、正负号和短标题的区别。
  const headline = source.title.normalize("NFKC").toLowerCase()
    .replace(/(?:_[^|_\d]{1,12}(?:财经|体育|科技|新闻))?(?:\s+-\s+|[|_])\s*[^|_\d]{1,16}(?:网|报|新闻|资讯|在线|传媒)\s*$/u, "")
    .replace(/[\s，,。!！“”「」]/gu, "");
  return headline.length >= 10 ? `title:${headline}` : source.id;
}

function ReferenceButton({ source, answer, conversationId, options, change }: ReferenceProps & { source: Source }) {
  if (!answer || answer.id <= 0 || !conversationId || !options || !change) return null;
  const references = options.references ?? [];
  const kind = source.url ? "web" : "document";
  const selected = references.find(item => item.kind === kind && item.source_id === source.id
    && item.conversation_id === conversationId && item.message_id === answer.id);
  return <ActionButton size="sm" variant="ghost" aria-label={`下轮引用 ${source.title}`} aria-pressed={!!selected}
    disabled={!selected && references.length >= 20}
    icon={selected ? <Check size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
    onClick={() => change({ ...options, references: selected ? references.filter(item => item !== selected) : [
      ...references, { kind, conversation_id: conversationId, message_id: answer.id, source_id: source.id }
    ] }, selected ? "已从下轮引用中移除" : "已加入下轮引用")}>下轮引用</ActionButton>;
}

function SourceRow({ source, ...props }: ReferenceProps & { source: Source }) {
  return <div className="context-source-row">
    <div className="context-source-origin">
      {source.url ? <><Globe size={13} aria-hidden="true" />{source.index} · </> : <FileText size={13} aria-hidden="true" />}
      {source.origin}
    </div>
    {source.url ? <a href={source.url} target="_blank" rel="noopener noreferrer">
      {source.title} <ArrowUpRight size={14} aria-hidden="true" />
    </a> : <strong>{source.title}</strong>}
    <div className="context-source-meta">
      <span>{source.published ? `${source.published} 发布` : "发布日期未知"}</span>
      {source.cited !== undefined && <span>{source.cited ? "正文已引用" : "正文未引用"}</span>}
      <ReferenceButton source={source} {...props} />
    </div>
    {source.text && <details>
      <summary><ChevronRight size={14} aria-hidden="true" />{source.label}</summary>
      <blockquote>{source.text}</blockquote>
    </details>}
  </div>;
}

/** 展示本轮来源及正文引用。传入已保存的回答、会话和上下文选项时，通过 change 回传下轮引用与反馈文案。 */
export function ContextSources({ agent, memory, memoryCount = 0, ...props }: ReferenceProps & {
  agent: AgentRunResult; memory?: ReactNode; memoryCount?: number;
}) {
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState("全部");
  const web = useMemo(() => webSourcesFromAgent(agent), [agent.events]);
  const content = agent.assets?.length && agent.output_blocks?.length
    ? agent.output_blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n\n")
    : props.answer?.content;
  const cited = useMemo(() => content === undefined ? undefined : inlineCitations(content, web), [content, web]);
  const local = agent.evidence ?? [];
  const total = web.length + local.length + memoryCount;
  if (!total) return <p className="context-source-empty" role="status">本轮没有记录来源。</p>;
  if (!web.length && !local.length) return memory;

  const counts = { 全部: total, 联网: web.length, 资料: local.length, 记忆: memoryCount };
  const filters = Object.entries(counts).filter(([, count]) => count > 0);
  const filter = filters.some(([label]) => label === selection) ? selection : "全部";
  const needle = query.trim().toLowerCase();
  const groups = new Map<string, Source[]>();
  // 先筛选再归组，搜索命中同题报道时直接显示匹配的链接，编号仍对应正文。
  function add(source: Source) {
    if (needle && ![source.title, source.origin, source.url, source.text].some(text => text?.toLowerCase().includes(needle))) return;
    const key = groupKey(source);
    const group = groups.get(key) ?? [];
    group.push(source);
    groups.set(key, group);
  }
  if (filter === "全部" || filter === "联网") web.forEach((source, index) => {
    const origin = new URL(source.url).hostname;
    const date = source.published_at?.trim();
    add({ id: source.url, index: index + 1, title: source.title || origin, origin, url: source.url,
      published: date?.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? date, cited: cited?.has(source.url), ...sourcePreview(source) });
  });
  if (filter === "全部" || filter === "资料") local.forEach(item => {
    const origin = item.source_kind === "attachment" ? "附件" : "资料库";
    add({ id: item.citation_id, title: item.title, origin: `${origin} · ${locatorLabel(item.locator)}`,
      cited: cited?.has(item.citation_id) ?? agent.citations?.some(entry => entry.citation_id === item.citation_id),
      text: item.excerpt, label: "资料摘录" });
  });

  return <div className="context-sources">
    {filters.length > 2 && <div className="context-source-filters" role="group" aria-label="筛选来源">
      {filters.map(([label, count]) => <ActionButton key={label} variant="ghost" size="sm"
        aria-pressed={filter === label} onClick={() => setSelection(label)}>{label} <span>{count}</span></ActionButton>)}
    </div>}
    {filter !== "记忆" && <>
      {(props.options?.references?.length ?? 0) >= 20 && <small>最多引用 20 条，请先移除已有引用。</small>}
      <div className="context-source-search">
        <Search size={15} aria-hidden="true" />
        <input type="search" aria-label="搜索网页和资料" placeholder="搜索网页和资料" value={query}
          onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
            event.stopPropagation();
            event.preventDefault();
            setQuery("");
          }} />
      </div>
      {!groups.size && <p className="context-source-empty" role="status">没有匹配的来源，试试其他关键词。</p>}
      {Array.from(groups, ([key, [first, ...others]]) => <div key={key} className="context-source-group">
        <SourceRow key={first.id} source={first} {...props} />
        {others.length > 0 && <details className="context-source-related">
          <summary><ChevronRight size={14} aria-hidden="true" />另有 {others.length} 条相似报道</summary>
          {others.map(item => <SourceRow key={item.id} source={item} {...props} />)}
        </details>}
      </div>)}
    </>}
    {(filter === "记忆" || (filter === "全部" && !needle)) && memory}
  </div>;
}
