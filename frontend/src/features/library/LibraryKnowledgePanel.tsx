import { useRef, useState, type FormEvent } from "react";
import { FileText, GitMerge, Pencil, Plus, Search, Undo2, X } from "lucide-react";
import { ActionButton } from "../../components/ui";
import type { LibraryKnowledgeItem, LibrarySource } from "../../types";
import type { HomePendingFact } from "../home/home-metrics";
import { LibraryDialog } from "./LibraryDialog";
import { hasReadableText } from "./library-state";

export type KnowledgeItemCreatePayload = {
  statement: string;
  category?: string;
  sensitivity?: "public" | "private" | "sensitive";
  status?: "pending" | "confirmed";
  source_id?: number | null;
  excerpt?: string;
  locator?: string;
};

export type KnowledgeItemEditPayload = {
  statement?: string;
  category?: string;
  sensitivity?: "public" | "private" | "sensitive";
};

export type LibraryKnowledgePanelProps = {
  sources: LibrarySource[];
  pendingFacts: HomePendingFact[];
  confirmedFacts: LibraryKnowledgeItem[];
  working: boolean;
  reviewAvailable: boolean;
  onReview: (id: number, action: "confirm" | "reject") => Promise<boolean>;
  onCreateKnowledgeItem?: (input: KnowledgeItemCreatePayload) => Promise<unknown>;
  onEditKnowledgeItem?: (id: number, changes: KnowledgeItemEditPayload) => Promise<unknown>;
  onRetractKnowledgeItem?: (id: number) => Promise<unknown>;
  onMergeKnowledgeItems?: (sourceId: number, targetId: number) => Promise<unknown>;
  onShowSources?: () => void;
  onOpenSource?: (sourceId: number) => void;
};

type KnowledgeDialogState =
  | { kind: "create" }
  | {
      kind: "edit";
      fact: {
        id: number;
        statement: string;
        category: string;
        sensitivity: "public" | "private" | "sensitive";
      };
    }
  | { kind: "merge"; sourceId: number; sourceStatement: string };

const categoryOptions = [
  ["knowledge", "通用知识"],
  ["preference", "偏好习惯"],
  ["project", "项目背景"],
  ["experience", "过往经验"],
  ["skill", "技能专长"]
] as const;

const sensitivityOptions = [
  ["private", "个人私密"],
  ["public", "可共享"],
  ["sensitive", "高度敏感"]
] as const;

/**
 * 知识条目管理面板：展示待确认与已确认知识及其来源证据，支持人工新增、审核、编辑、撤回与合并。
 */
export function LibraryKnowledgePanel({
  sources,
  pendingFacts,
  confirmedFacts,
  working,
  reviewAvailable,
  onReview,
  onCreateKnowledgeItem,
  onEditKnowledgeItem,
  onRetractKnowledgeItem,
  onMergeKnowledgeItems,
  onShowSources,
  onOpenSource
}: LibraryKnowledgePanelProps) {
  const [status, setStatus] = useState("all");
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [mutating, setMutating] = useState(false);
  const [dialog, setDialog] = useState<KnowledgeDialogState | null>(null);
  const [statement, setStatement] = useState("");
  const [category, setCategory] = useState("knowledge");
  const [sensitivity, setSensitivity] = useState<"public" | "private" | "sensitive">("private");
  const [createStatus, setCreateStatus] = useState<"confirmed" | "pending">("confirmed");
  const [sourceId, setSourceId] = useState("");
  const [locator, setLocator] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const [mergeTargetId, setMergeTargetId] = useState("");

  const panelRef = useRef<HTMLElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const statusSelect = useRef<HTMLSelectElement>(null);
  const keyword = query.trim().toLowerCase();
  const titles = new Map(sources.map((source) => [source.id, source.title]));
  const activeDocs = sources.filter((source) => !source.trashed_at && source.enabled);
  const pending = pendingFacts.filter((fact) => fact.statement.trim());
  const confirmed = confirmedFacts.filter((fact) => fact.status === "confirmed");
  const allMergeable = [
    ...confirmed.map((item) => ({ id: item.id, statement: item.statement })),
    ...pending.map((item) => ({ id: item.id, statement: item.statement }))
  ];
  const groups = [
    {
      status: "pending" as const,
      label: "待确认内容",
      heading: "待确认知识",
      empty: "暂无待确认知识。对话或附件中沉淀的知识会先出现在这里。",
      facts: pending.map((item) => ({
        ...item,
        category: item.category || "knowledge",
        sensitivity: "private" as const
      }))
    },
    {
      status: "confirmed" as const,
      label: "已确认知识",
      heading: "已确认知识",
      empty: "还没有已确认知识。确认待审核条目或手动新增后，可以在这里查看。",
      facts: confirmed.map((item) => ({
        ...item,
        category: item.category || "knowledge",
        sensitivity: item.sensitivity ?? ("private" as const)
      }))
    }
  ]
    .filter((group) => status === "all" || group.status === status)
    .map((group) => ({
      ...group,
      facts: group.facts
        .map((fact) => ({
          ...fact,
          evidence: (fact.evidence ?? [])
            .map((entry) => ({
              sourceId: entry.source_id ?? null,
              title: (entry.source_id != null && titles.get(entry.source_id)) || entry.source_title?.trim() || "",
              locator: entry.locator?.trim(),
              excerpt: entry.excerpt?.trim()
            }))
            .filter((entry) => entry.title || entry.locator || entry.excerpt)
        }))
        .filter(
          (fact) =>
            !keyword ||
            [fact.statement, fact.category, ...fact.evidence.flatMap((entry) => [entry.title, entry.locator, entry.excerpt])].some(
              (field) => field?.toLowerCase().includes(keyword)
            )
        )
    }));
  const hasMatches = groups.some((group) => group.facts.length > 0);
  const readyCount = sources.filter((source) => !source.trashed_at && source.enabled && hasReadableText(source)).length;
  const busy = working || mutating;

  function openCreateDialog() {
    setError("");
    setStatement("");
    setCategory("knowledge");
    setSensitivity("private");
    setCreateStatus("confirmed");
    setSourceId("");
    setLocator("");
    setExcerpt("");
    setDialog({ kind: "create" });
  }

  function openEditDialog(fact: {
    id: number;
    statement: string;
    category: string;
    sensitivity: "public" | "private" | "sensitive";
  }) {
    setError("");
    setStatement(fact.statement);
    setCategory(fact.category || "knowledge");
    setSensitivity(fact.sensitivity);
    setDialog({ kind: "edit", fact });
  }

  function openMergeDialog(fact: { id: number; statement: string }) {
    const candidates = allMergeable.filter((item) => item.id !== fact.id);
    if (!candidates.length) return;
    setError("");
    setMergeTargetId(String(candidates[0].id));
    setDialog({ kind: "merge", sourceId: fact.id, sourceStatement: fact.statement });
  }

  async function handleRetract(id: number) {
    if (!onRetractKnowledgeItem) return;
    setError("");
    setNotice("");
    setMutating(true);
    try {
      await onRetractKnowledgeItem(id);
      setNotice("已撤回这条知识");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "撤回知识失败，请重试");
    } finally {
      setMutating(false);
    }
  }

  async function submitDialog(event: FormEvent) {
    event.preventDefault();
    if (!dialog) return;
    setError("");
    setNotice("");
    setMutating(true);
    try {
      if (dialog.kind === "create") {
        if (!onCreateKnowledgeItem) throw new Error("新增知识条目接口不可用");
        await onCreateKnowledgeItem({
          statement: statement.trim(),
          category: category.trim() || "knowledge",
          sensitivity,
          status: createStatus,
          source_id: sourceId ? Number(sourceId) : null,
          locator: locator.trim(),
          excerpt: excerpt.trim()
        });
        setNotice("已新增知识条目");
      }
      if (dialog.kind === "edit") {
        if (!onEditKnowledgeItem) throw new Error("编辑知识条目接口不可用");
        await onEditKnowledgeItem(dialog.fact.id, {
          statement: statement.trim(),
          category: category.trim() || "knowledge",
          sensitivity
        });
        setNotice("已保存知识编辑");
      }
      if (dialog.kind === "merge") {
        if (!onMergeKnowledgeItems || !mergeTargetId) throw new Error("请选择要合并的目标条目");
        await onMergeKnowledgeItems(dialog.sourceId, Number(mergeTargetId));
        setNotice("已合并知识条目");
      }
      setDialog(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "操作失败，请重试");
    } finally {
      setMutating(false);
    }
  }

  return (
    <section ref={panelRef} className="fl-knowledge" aria-label="知识条目">
      <header>
        <div>
          <h2>知识条目</h2>
          <p>核对来源证据后确认、编辑、撤回或合并知识，供后续问答与创作使用。</p>
        </div>
        <div className="fl-knowledge-header-actions">
          {onCreateKnowledgeItem && (
            <ActionButton variant="primary" icon={<Plus size={16} />} disabled={busy} onClick={openCreateDialog}>
              新增知识条目
            </ActionButton>
          )}
          {onShowSources && (
            <ActionButton className="fl-button" icon={<FileText size={17} />} onClick={onShowSources}>
              查看知识文档
            </ActionButton>
          )}
        </div>
      </header>
      {error && !dialog && (
        <p className="fl-error" role="alert">
          {error}
          <button type="button" aria-label="关闭知识条目错误" onClick={() => setError("")}>
            <X size={16} />
          </button>
        </p>
      )}
      <div className="fl-knowledge-summary" aria-label="知识概览">
        <div>
          <strong>{pending.length}</strong>
          <span>条待确认知识</span>
        </div>
        <div>
          <strong>{confirmed.length}</strong>
          <span>条已确认知识</span>
        </div>
        <div>
          <strong>{readyCount}</strong>
          <span>份知识文档</span>
        </div>
      </div>
      <div className="fl-knowledge-tools">
        <label className="fl-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            ref={searchInput}
            aria-label="搜索知识"
            placeholder="搜索知识内容或来源证据"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setNotice("");
            }}
          />
        </label>
        <label className="fl-scope-select">
          知识状态
          <select
            value={status}
            ref={statusSelect}
            onChange={(event) => {
              setStatus(event.target.value);
              setNotice("");
            }}
          >
            <option value="all">全部状态</option>
            <option value="pending">待确认</option>
            <option value="confirmed">已确认</option>
          </select>
        </label>
      </div>
      <p className="fl-knowledge-feedback" role="status">
        {notice || (keyword ? `找到 ${groups.reduce((sum, group) => sum + group.facts.length, 0)} 条知识` : "")}
      </p>
      {keyword && !hasMatches && (
        <div className="fl-knowledge-empty">
          <h3>没有找到匹配的知识</h3>
          <p>可以更换关键词，或调整知识状态。</p>
          <ActionButton
            className="fl-button"
            onClick={() => {
              setQuery("");
              searchInput.current?.focus();
            }}
          >
            清除搜索
          </ActionButton>
        </div>
      )}
      {groups
        .filter((group) => !keyword || group.facts.length)
        .map((group) => (
          <section key={group.status} className="fl-knowledge-section" aria-label={group.label}>
            <h3>
              {group.heading} <small>{group.facts.length}</small>
            </h3>
            {group.facts.length ? (
              <ul>
                {group.facts.map((fact) => (
                  <li key={fact.id}>
                    <div className="fl-knowledge-item-head">
                      <strong>{fact.statement}</strong>
                      <span className="fl-knowledge-badge">{fact.category}</span>
                    </div>
                    {fact.evidence.length ? (
                      <details>
                        <summary>查看来源证据（{fact.evidence.length}）</summary>
                        {fact.evidence.map((entry, index) => (
                          <div key={index} className="fl-knowledge-evidence">
                            {entry.sourceId && onOpenSource ? (
                              <button
                                type="button"
                                className="fl-knowledge-source-link"
                                onClick={() => onOpenSource(entry.sourceId!)}
                              >
                                {entry.title || `来源文档 #${entry.sourceId}`}
                              </button>
                            ) : (
                              <strong>{entry.title || "未提供来源标题"}</strong>
                            )}
                            {entry.locator && <small>{entry.locator}</small>}
                            {entry.excerpt && <blockquote>{entry.excerpt}</blockquote>}
                          </div>
                        ))}
                      </details>
                    ) : (
                      <small>暂无来源证据</small>
                    )}
                    <div className="fl-knowledge-actions">
                      {group.status === "pending" && (
                        <>
                          {(["confirm", "reject"] as const).map((action) => (
                            <ActionButton
                              key={action}
                              size="sm"
                              className={action === "confirm" ? "fl-button primary" : "fl-button"}
                              disabled={busy || !reviewAvailable}
                              onClick={async (event) => {
                                const button = event.currentTarget;
                                setNotice("");
                                if (!(await onReview(fact.id, action))) return;
                                setNotice(action === "confirm" ? "已确认这条知识" : "已拒绝这条知识");
                                // 审核后所在行消失，保留用户在等待期间主动移走的焦点。
                                if (document.activeElement === button || document.activeElement === document.body) {
                                  statusSelect.current?.focus();
                                }
                              }}
                            >
                              {action === "confirm" ? "确认" : "不是"}
                            </ActionButton>
                          ))}
                          {!reviewAvailable && <small>当前无法审核</small>}
                        </>
                      )}
                      {onEditKnowledgeItem && (
                        <ActionButton
                          size="sm"
                          className="fl-button"
                          icon={<Pencil size={14} />}
                          disabled={busy}
                          onClick={() => openEditDialog(fact)}
                        >
                          编辑
                        </ActionButton>
                      )}
                      {onRetractKnowledgeItem && (
                        <ActionButton
                          size="sm"
                          className="fl-button"
                          icon={<Undo2 size={14} />}
                          disabled={busy}
                          onClick={() => void handleRetract(fact.id)}
                        >
                          撤回
                        </ActionButton>
                      )}
                      {onMergeKnowledgeItems && allMergeable.length >= 2 && (
                        <ActionButton
                          size="sm"
                          className="fl-button"
                          icon={<GitMerge size={14} />}
                          disabled={busy}
                          onClick={() => openMergeDialog(fact)}
                        >
                          合并
                        </ActionButton>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="fl-knowledge-empty">{group.empty}</p>
            )}
          </section>
        ))}

      {dialog && (
        <LibraryDialog
          title={
            dialog.kind === "create"
              ? "新增知识条目"
              : dialog.kind === "edit"
                ? "编辑知识条目"
                : "合并知识条目"
          }
          close={() => setDialog(null)}
          busy={busy}
          container={panelRef}
        >
          {error && (
            <p className="fl-dialog-error" role="alert">
              {error}
            </p>
          )}
          <form onSubmit={(event) => void submitDialog(event)}>
            {dialog.kind === "merge" ? (
              <>
                <p className="fl-settings-hint">将当前条目合并到目标条目后，当前条目会被标记为已合并并保留目标条目。</p>
                <p className="fl-merge-source">待合并条目：{dialog.sourceStatement}</p>
                <label className="fl-field">
                  目标知识条目
                  <select
                    aria-label="目标知识条目"
                    value={mergeTargetId}
                    onChange={(event) => setMergeTargetId(event.target.value)}
                    required
                  >
                    {allMergeable
                      .filter((item) => item.id !== dialog.sourceId)
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.statement}
                        </option>
                      ))}
                  </select>
                </label>
              </>
            ) : (
              <>
                <label className="fl-field">
                  知识内容
                  <textarea
                    aria-label="知识内容"
                    rows={4}
                    required
                    maxLength={5000}
                    value={statement}
                    onChange={(event) => setStatement(event.target.value)}
                  />
                </label>
                <label className="fl-field">
                  分类
                  <select
                    aria-label="知识分类"
                    value={category}
                    onChange={(event) => setCategory(event.target.value)}
                  >
                    {categoryOptions.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="fl-field">
                  隐私级别
                  <select
                    aria-label="隐私级别"
                    value={sensitivity}
                    onChange={(event) =>
                      setSensitivity(event.target.value as "public" | "private" | "sensitive")
                    }
                  >
                    {sensitivityOptions.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                {dialog.kind === "create" && (
                  <>
                    <label className="fl-field">
                      条目状态
                      <select
                        aria-label="条目状态"
                        value={createStatus}
                        onChange={(event) => setCreateStatus(event.target.value as "confirmed" | "pending")}
                      >
                        <option value="confirmed">已确认</option>
                        <option value="pending">待确认</option>
                      </select>
                    </label>
                    <label className="fl-field">
                      关联知识文档（可选）
                      <select
                        aria-label="关联知识文档"
                        value={sourceId}
                        onChange={(event) => setSourceId(event.target.value)}
                      >
                        <option value="">不关联文档</option>
                        {activeDocs.map((doc) => (
                          <option key={doc.id} value={doc.id}>
                            {doc.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="fl-field">
                      来源定位（可选）
                      <input
                        aria-label="来源定位"
                        maxLength={500}
                        placeholder="例如：第 3 章 / 对话记录"
                        value={locator}
                        onChange={(event) => setLocator(event.target.value)}
                      />
                    </label>
                    <label className="fl-field">
                      来源摘录（可选）
                      <textarea
                        aria-label="来源摘录"
                        rows={3}
                        maxLength={5000}
                        value={excerpt}
                        onChange={(event) => setExcerpt(event.target.value)}
                      />
                    </label>
                  </>
                )}
              </>
            )}
            <footer>
              <button type="button" className="fl-button" disabled={busy} onClick={() => setDialog(null)}>
                取消
              </button>
              <button type="submit" className="fl-button primary" disabled={busy}>
                {busy
                  ? "处理中…"
                  : dialog.kind === "create"
                    ? "保存条目"
                    : dialog.kind === "edit"
                      ? "保存修改"
                      : "确认合并"}
              </button>
            </footer>
          </form>
        </LibraryDialog>
      )}
    </section>
  );
}
