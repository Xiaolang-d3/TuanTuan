import { useRef, useState } from "react";
import { FileText, Search } from "lucide-react";
import { ActionButton } from "../../components/ui";
import type { LibraryBundle, LibrarySource } from "../../types";
import type { HomePendingFact } from "../home/home-metrics";
import { knowledgeUse } from "./library-state";

/** 用资料库当前的知识条目和来源展示审核列表，审核结果由调用方同步。 */
export function LibraryKnowledgePanel({ sources, pendingFacts, confirmedFacts, working, reviewAvailable, onReview, onShowSources }: {
  sources: LibrarySource[];
  pendingFacts: HomePendingFact[];
  confirmedFacts: LibraryBundle["facts"];
  working: boolean;
  reviewAvailable: boolean;
  onReview: (id: number, action: "confirm" | "reject") => Promise<boolean>;
  onShowSources: () => void;
}) {
  const [status, setStatus] = useState("all");
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const statusSelect = useRef<HTMLSelectElement>(null);
  const keyword = query.trim().toLowerCase();
  const titles = new Map(sources.map((source) => [source.id, source.title]));
  const pending = pendingFacts.filter((fact) => fact.statement.trim());
  const confirmed = confirmedFacts.filter((fact) => fact.status === "confirmed");
  const groups = [
    { status: "pending", label: "待确认内容", heading: "待确认知识", empty: "暂无待确认知识。对话中提出的知识会先出现在这里。", facts: pending },
    { status: "confirmed", label: "已确认知识", heading: "已确认知识", empty: "还没有已确认知识。确认待审核的条目后，可以在这里查看。", facts: confirmed }
  ].filter((group) => status === "all" || group.status === status).map((group) => ({
    ...group,
    facts: group.facts.map((fact) => ({
      ...fact,
      evidence: (fact.evidence ?? []).map((entry) => ({
        title: (entry.source_id != null && titles.get(entry.source_id)) || entry.source_title?.trim() || "",
        locator: entry.locator?.trim(),
        excerpt: entry.excerpt?.trim()
      })).filter((entry) => entry.title || entry.locator || entry.excerpt)
    })).filter((fact) => !keyword || [fact.statement, ...fact.evidence.flatMap((entry) => [entry.title, entry.locator, entry.excerpt])]
      .some((field) => field?.toLowerCase().includes(keyword)))
  }));
  const hasMatches = groups.some((group) => group.facts.length > 0);
  const readyCount = sources.filter((source) => !source.trashed_at && knowledgeUse(source) === "ready").length;

  return <section className="fl-knowledge" aria-label="知识管理">
    <header>
      <div><h2>知识管理</h2><p>核对来源后确认知识，供后续问答与创作使用。</p></div>
      <ActionButton className="fl-button" icon={<FileText size={17} />} onClick={onShowSources}>查看长期资料</ActionButton>
    </header>
    <div className="fl-knowledge-summary" aria-label="知识概览">
      <div><strong>{pending.length}</strong><span>条待确认知识</span></div>
      <div><strong>{confirmed.length}</strong><span>条已确认知识</span></div>
      <div><strong>{readyCount}</strong><span>份长期资料</span></div>
    </div>
    <div className="fl-knowledge-tools">
      <label className="fl-search"><Search size={16} aria-hidden="true" />
        <input type="search" ref={searchInput} aria-label="搜索知识" placeholder="搜索知识内容或来源证据" value={query}
          onChange={(event) => { setQuery(event.target.value); setNotice(""); }} />
      </label>
      <label className="fl-scope-select">知识状态
        <select value={status} ref={statusSelect} onChange={(event) => { setStatus(event.target.value); setNotice(""); }}>
          <option value="all">全部状态</option><option value="pending">待确认</option><option value="confirmed">已确认</option>
        </select>
      </label>
    </div>
    <p className="fl-knowledge-feedback" role="status">{notice || (keyword ? `找到 ${groups.reduce((sum, group) => sum + group.facts.length, 0)} 条知识` : "")}</p>
    {keyword && !hasMatches && <div className="fl-knowledge-empty">
      <h3>没有找到匹配的知识</h3><p>可以更换关键词，或调整知识状态。</p>
      <ActionButton className="fl-button" onClick={() => { setQuery(""); searchInput.current?.focus(); }}>清除搜索</ActionButton>
    </div>}
    {groups.filter((group) => !keyword || group.facts.length).map((group) => <section key={group.status} className="fl-knowledge-section" aria-label={group.label}>
      <h3>{group.heading} <small>{group.facts.length}</small></h3>
      {group.facts.length ? <ul>{group.facts.map((fact) => <li key={fact.id}>
        <strong>{fact.statement}</strong>
        {fact.evidence.length ? <details>
          <summary>查看来源证据（{fact.evidence.length}）</summary>
          {fact.evidence.map((entry, index) => <div key={index} className="fl-knowledge-evidence">
            <strong>{entry.title || "未提供来源标题"}</strong>
            {entry.locator && <small>{entry.locator}</small>}
            {entry.excerpt && <blockquote>{entry.excerpt}</blockquote>}
          </div>)}
        </details> : <small>暂无来源证据</small>}
        {group.status === "pending" && <div className="fl-knowledge-actions">{(["confirm", "reject"] as const).map((action) =>
          <ActionButton key={action} size="sm" className={action === "confirm" ? "fl-button primary" : "fl-button"}
            disabled={working || !reviewAvailable} onClick={async (event) => {
              const button = event.currentTarget;
              setNotice("");
              if (!await onReview(fact.id, action)) return;
              setNotice(action === "confirm" ? "已确认这条知识" : "已拒绝这条知识");
              // 审核后所在行消失，保留用户在等待期间主动移走的焦点。
              if (document.activeElement === button || document.activeElement === document.body) statusSelect.current?.focus();
            }}>{action === "confirm" ? "确认" : "不是"}</ActionButton>
        )}{!reviewAvailable && <small>当前无法审核</small>}</div>}
      </li>)}</ul> : <p className="fl-knowledge-empty">{group.empty}</p>}
    </section>)}
  </section>;
}
