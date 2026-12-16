import { useContext } from "react";
import { ArrowRight, ArrowUpRight, ChevronDown, Columns2 } from "lucide-react";
import { ActionButton } from "../../components/ui";
import { QuickReplyContext } from "../../components/ChatWorkspaceChoices";
import { citationIndex, sourcePreview, type WebSource } from "./ChatMarkdown";
import { MarkdownTable } from "./MarkdownTable";
import { webSourceLabel } from "./webSourceLabel";
import "./web-answer-links.css";

/** 从回答里选出有公开检索记录的链接，并保留来源面板的原始编号。 */
export function citedWebLinks(content: string, sources: WebSource[]) {
  // 后端输出 [来源](<URL>)，同时兼容普通 Markdown 链接。只展示事件中存在的来源。
  const text = content.replace(/```[\s\S]*?```|`[^`\n]*`/g, "");
  const indices = new Set(Array.from(text.matchAll(/\]\(\s*(?:<(https?:\/\/[^>\s]+)>|(https?:\/\/[^\s)]+))\s*\)/g),
    match => citationIndex((match[1] || match[2]).replace(/&amp;/g, "&"), sources)));
  return [...indices].flatMap(index => {
    if (index < 0) return [];
    const source = sources[index];
    return [{ source, index, preview: sourcePreview(source), domain: new URL(source.url).hostname, label: webSourceLabel(source) }];
  });
}

const merchantNames: Record<string, string> = {
  "item.jd.com": "京东",
  "item.m.jd.com": "京东",
  "detail.tmall.com": "天猫",
  "item.taobao.com": "淘宝",
};

/** 展示已引用的商品直链或网页，并为最近一轮提供可编辑追问。 */
export function WebAnswerLinks({ links: citedLinks, last, partial, onOpen }: {
  links: ReturnType<typeof citedWebLinks>;
  last: boolean;
  partial: boolean;
  onOpen: (index: number) => void;
}) {
  const reply = useContext(QuickReplyContext);
  const links = partial ? [] : citedLinks;
  const products = links.filter(link => link.label === "商品详情").slice(0, 3);
  const canDraft = last && reply?.draft && !reply.busy;
  if (products.length) {
    return <section className="web-answer-products" aria-label="商品链接">
      <div className="web-product-links">
        {products.map(({ source, domain }) => (
          <a key={source.url} href={source.url} rel="noreferrer" target="_blank" title={source.title}
            aria-label={`${source.title} ${merchantNames[domain]}`}>
            <span>{source.title}</span><small>{merchantNames[domain]}</small><ArrowUpRight size={13} aria-hidden="true" />
          </a>
        ))}
        {canDraft && <button type="button" className="chat-choice-chip"
          onClick={() => reply.draft?.("继续核实同款价格和购买链接")}>核实同款价格</button>}
      </div>
      {products.length > 1 && <details className="message-markdown web-compare web-compare-excerpts">
        <summary>
          <span><Columns2 size={16} aria-hidden="true" />对比 {products.length} 个商品</span>
          <ChevronDown className="web-compare-chevron" size={15} aria-hidden="true" />
        </summary>
        <MarkdownTable aria-label="商品来源对比">
          <thead><tr><th scope="col">比较项</th>{products.map(({ source }) => <th scope="col" key={source.url}>{source.title}</th>)}</tr></thead>
          <tbody>
            <tr><th scope="row">销售平台</th>{products.map(({ source, domain }) => <td key={source.url}>{merchantNames[domain]}</td>)}</tr>
            <tr><th scope="row">来源内容</th>{products.map(({ source, preview }) => <td key={source.url}>{preview.text ? `${preview.label} · ${preview.text.slice(0, 180)}` : "暂无摘录"}</td>)}</tr>
          </tbody>
        </MarkdownTable>
      </details>}
    </section>;
  }

  const prompts = partial ? [["继续核实", "继续核实上次未确认的信息"]] : [
    ...(links.some(link => link.label === "官方网站") ? [] : [["查找官方资料", "继续查找官方资料"]]),
    ...(links.length > 1 ? [["核对来源分歧", "继续核对这些来源的分歧"]] : []),
  ];
  if (!partial && !links.length) return null;
  return <>
    {links.length > 0 && <section className="web-answer-links" aria-label="回答中的链接">
      {links.slice(0, 3).map(({ source, index, label, domain, preview }) => (
        <div key={source.url} className="web-answer-link">
          <a href={source.url} rel="noreferrer" target="_blank">
            <span className="web-answer-meta"><b>{label}</b>{domain}</span>
            <strong>{source.title || domain} <ArrowUpRight size={14} aria-hidden="true" /></strong>
            {preview.text && <span className="web-source-preview"><small>{preview.label} · </small>{preview.text}</span>}
          </a>
          <ActionButton size="sm" variant="ghost" aria-label={`查看来源 ${index + 1}`} onClick={event => {
            event.currentTarget.focus({ preventScroll: true });
            onOpen(index);
          }}>依据 {index + 1}</ActionButton>
        </div>
      ))}
    </section>}
    {canDraft && prompts.length > 0 && <div className="web-follow-ups" role="group" aria-label="快捷追问">
      {prompts.map(([label, text]) => <button type="button" className="chat-choice-chip" key={label}
        onClick={() => reply.draft?.(text)}>{label}<ArrowRight size={13} aria-hidden="true" /></button>)}
    </div>}
  </>;
}
