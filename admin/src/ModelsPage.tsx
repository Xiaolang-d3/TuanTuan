import { useEffect, useState } from "react";
import { Catalog, Connection, MediaPrice, ModelHealthMap, ModelTestResult, Profile, request } from "./api";
import { ConfirmDialog, EmptyState, Icon, LoadingBlock, Modal, StatusBadge, Toast, formatTime } from "./ui";

/** 供应商预设：选择后自动填入名称、地址与协议，只需再填密钥。 */
const PRESETS = [
  { name: "OpenAI", url: "https://api.openai.com/v1", protocol: "openai" },
  { name: "Anthropic", url: "https://api.anthropic.com", protocol: "anthropic" },
  { name: "Google Gemini", url: "https://generativelanguage.googleapis.com/v1beta", protocol: "gemini" },
  { name: "DeepSeek", url: "https://api.deepseek.com/v1", protocol: "openai" },
  { name: "Kimi", url: "https://api.moonshot.cn/v1", protocol: "openai" },
  { name: "智谱 GLM", url: "https://open.bigmodel.cn/api/paas/v4", protocol: "openai" },
  { name: "通义千问", url: "https://dashscope.aliyuncs.com/compatible-mode/v1", protocol: "openai" },
  { name: "火山方舟", url: "https://ark.cn-beijing.volces.com/api/v3", protocol: "openai" },
  { name: "OpenRouter", url: "https://openrouter.ai/api/v1", protocol: "openai" },
  { name: "Ollama", url: "http://127.0.0.1:11434", protocol: "ollama" }
];
const CUSTOM = "__custom__";
const PROTOCOLS = ["auto", "openai", "responses", "anthropic", "gemini", "ollama"];
const CAPABILITIES = [["vision", "视觉"], ["tools", "工具调用"], ["streaming", "流式"], ["chat", "文本对话"], ["image_generation", "图片生成"], ["video_generation", "视频生成"]] as const;
const TYPE_LABELS: Record<string, string> = { chat: "对话", image: "生图", video: "视频" };
const typeText = (types?: string[]) => types?.length ? types.map((type) => TYPE_LABELS[type] ?? type).join(" / ") : "未识别";
const LEVELS = [["unknown", "未知"], ["supported", "支持"], ["unsupported", "不支持"]] as const;
const PURPOSE_LABELS = { chat: "对话", image: "生图", vision: "图像理解", video: "视频生成" };
const emptyDraft = { name: "", model_base_url: "", model_protocol: "auto", api_key: "" };

type Entry = { id: string; output_types: string[]; output_types_source: string };
type Found = { models: string[]; entries: Entry[]; picked: Set<string>; query: string; kind: string; publishOnAdd: boolean };
type ConfirmTarget =
  | { kind: "connection"; connection: Connection }
  | { kind: "profile"; profile: Profile };

function visionLabel(profile: Profile) {
  if (profile.supported_purposes.includes("vision")) return "支持图像理解";
  if (profile.capabilities?.vision === "unsupported") return "图像理解不支持";
  if (profile.output_types?.length && !profile.output_types.includes("chat")) return "图像理解不适用";
  if (profile.capabilities?.vision === "supported" || profile.context_limit != null || profile.capabilities?.streaming === "unsupported") return "图像理解暂不可选";
  return "图像理解待确认";
}

const MEDIA_KINDS = [
  { kind: "image", label: "生图单价 ($/张)", unit: "张" },
  { kind: "video", label: "视频单价 ($/秒)", unit: "秒" },
] as const;
type PriceMap = Record<string, number>;

const mediaKinds = (profile: Profile) => MEDIA_KINDS.filter(({ kind }) => profile.supported_purposes.includes(kind) || profile.output_types?.includes(kind));
const toPriceMap = (items: MediaPrice[]): PriceMap => Object.fromEntries(items.map((item) => [`${item.profile_id}:${item.kind}`, item.unit_price_usd]));
// 单价未加载完时不标“未定价”，避免误报。
const missingPrice = (profile: Profile, prices?: PriceMap) =>
  Boolean(prices && profile.enabled && mediaKinds(profile).some(({ kind }) => prices[`${profile.id}:${kind}`] === undefined));

function priceSummary(profile: Profile, prices?: PriceMap) {
  const input = profile.price_per_million_input;
  const output = profile.price_per_million_output;
  const parts = [
    ...(input == null && output == null ? [] : [`输入 $${input ?? "-"} / 输出 $${output ?? "-"} (每百万 token)`]),
    ...mediaKinds(profile).flatMap(({ kind, unit }) => {
      const price = prices?.[`${profile.id}:${kind}`];
      return price === undefined ? [] : [`$${price} / ${unit}`];
    }),
  ];
  return parts.join(" · ") || "未设定价";
}

const json = (method: string, body: unknown) => ({ method, body: JSON.stringify(body) });

type AllModelsProps = {
  catalog: Catalog;
  health: ModelHealthMap;
  prices?: PriceMap;
  testResults: Record<string, ModelTestResult>;
  busy: string;
  picked: Set<string>;
  onPick: (next: Set<string>) => void;
  onToggle: (profile: Profile, enabled: boolean) => void;
  onTest: (profiles: Profile[]) => void;
  onEdit: (profile: Profile) => void;
  onBatchPublish: (profiles: Profile[], enabled: boolean) => void;
};

/** 跨供应商的全部模型视图：按名称、类型、发布状态与供应商筛选，批量操作只作用于当前筛选结果中的选中项。 */
function AllModelsTable({ catalog, health, prices, testResults, busy, picked, onPick, onToggle, onTest, onEdit, onBatchPublish }: AllModelsProps) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [status, setStatus] = useState<"" | "published" | "draft">("");
  const [connectionId, setConnectionId] = useState("");
  const connections = new Map(catalog.connections.map((item) => [item.id, item]));
  const keyword = query.trim().toLowerCase();
  const rows = catalog.profiles.filter((profile) =>
    profile.model_name.toLowerCase().includes(keyword)
    && (!kind || (kind === "unknown" ? !profile.output_types?.length : profile.output_types?.includes(kind)))
    && (!status || profile.enabled === (status === "published"))
    && (!connectionId || profile.connection_id === connectionId));
  const pickedRows = rows.filter((profile) => picked.has(profile.id));

  return (
    <section className="panel">
      <div className="panel-header">
        <h3>全部模型 <small className="muted">{rows.length} / {catalog.profiles.length} 个</small></h3>
      </div>
      <div className="row">
        <span className="search-box">
          <Icon name="search" />
          <input aria-label="搜索模型" placeholder="搜索模型 ID" value={query} onChange={(event) => setQuery(event.target.value)} />
        </span>
        <select aria-label="筛选类型" value={kind} onChange={(event) => setKind(event.target.value)}>
          <option value="">全部类型</option>
          {Object.entries(TYPE_LABELS).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          <option value="unknown">未识别</option>
        </select>
        <select aria-label="筛选发布状态" value={status} onChange={(event) => setStatus(event.target.value as "" | "published" | "draft")}>
          <option value="">全部状态</option>
          <option value="published">已发布</option>
          <option value="draft">未发布</option>
        </select>
        <select aria-label="筛选供应商" value={connectionId} onChange={(event) => setConnectionId(event.target.value)}>
          <option value="">全部供应商</option>
          {catalog.connections.map((item) => <option key={item.id} value={item.id}>{item.name || item.model_base_url}</option>)}
        </select>
      </div>
      {pickedRows.length > 0 && (
        <div className="row inline-add-bar">
          <span>已选中 {pickedRows.length} 个模型</span>
          <button type="button" className="small" disabled={Boolean(busy)} onClick={() => onBatchPublish(pickedRows, true)}>批量发布</button>
          <button type="button" className="small" disabled={Boolean(busy)} onClick={() => onBatchPublish(pickedRows, false)}>批量停用</button>
          <button type="button" className="small" disabled={Boolean(busy)} onClick={() => onTest(pickedRows)}>{busy === "test-all" ? "测试中…" : "测试所选"}</button>
          <button type="button" className="small ghost" onClick={() => onPick(new Set())}>取消选择</button>
        </div>
      )}
      {!rows.length ? <EmptyState title="没有匹配的模型" description="可调整搜索或筛选条件。" /> : (
        <div className="table-wrap">
          <table className="card-table">
            <thead>
              <tr>
                <th className="cell-select">
                  <input
                    type="checkbox"
                    aria-label="全选当前结果"
                    checked={rows.every((profile) => picked.has(profile.id))}
                    onChange={(event) => onPick(event.target.checked ? new Set(rows.map((profile) => profile.id)) : new Set())}
                  />
                </th>
                <th>模型</th><th>供应商</th><th>发布状态</th><th>近 24h 健康</th><th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((profile) => {
                const connection = connections.get(profile.connection_id);
                const stat = health[profile.id];
                const result = testResults[profile.id];
                return (
                  <tr key={profile.id}>
                    <td className="cell-select">
                      <input
                        type="checkbox"
                        aria-label={`选择 ${profile.model_name}`}
                        checked={picked.has(profile.id)}
                        onChange={(event) => {
                          const next = new Set(picked);
                          if (event.target.checked) next.add(profile.id); else next.delete(profile.id);
                          onPick(next);
                        }}
                      />
                    </td>
                    <td className="cell-main">
                      <div className="row">
                        <strong>{profile.model_name}</strong>
                        <StatusBadge>{typeText(profile.output_types)}</StatusBadge>
                        {result && <StatusBadge tone={result.ok ? "success" : "danger"}>{result.ok ? `测试通过 ${result.latency_ms}ms` : `测试失败：${result.message}`}</StatusBadge>}
                        {missingPrice(profile, prices) && <StatusBadge tone="warning">未定价，不计费用</StatusBadge>}
                      </div>
                      <div className="muted">{priceSummary(profile, prices)}</div>
                    </td>
                    <td data-label="供应商">
                      <div>
                        {connection?.name || connection?.model_base_url}
                        {connection && !connection.enabled && <div className="muted">供应商已停用</div>}
                      </div>
                    </td>
                    <td data-label="发布状态">
                      <label className="inline">
                        <input type="checkbox" checked={profile.enabled} disabled={Boolean(busy)} onChange={(event) => onToggle(profile, event.target.checked)} /> 发布给用户
                      </label>
                    </td>
                    <td className="muted" data-label="近 24h">{stat && stat.calls > 0 ? `${stat.calls} 次 · 成功率 ${stat.success_rate ?? "-"}% · ${stat.avg_latency_ms ?? "-"} ms` : "暂无调用"}</td>
                    <td data-label="操作" className="cell-actions">
                      <div className="row">
                        <button type="button" className="small" disabled={Boolean(busy)} onClick={() => onTest([profile])}>测试</button>
                        <button type="button" className="small" onClick={() => onEdit(profile)}>编辑</button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function ModelsPage() {
  const [catalog, setCatalog] = useState<Catalog>();
  const [health, setHealth] = useState<ModelHealthMap>({});
  const [testResults, setTestResults] = useState<Record<string, ModelTestResult>>({});
  const [prices, setPrices] = useState<PriceMap>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selectedId, setSelectedId] = useState<string | "new">();
  const [draft, setDraft] = useState(emptyDraft);
  const [editing, setEditing] = useState(false);
  const [editingProfile, setEditingProfile] = useState<Profile>();
  const [manualOpen, setManualOpen] = useState(false);
  const [manualModel, setManualModel] = useState("");
  const [manualType, setManualType] = useState<"chat" | "image" | "video">("chat");
  const [pickedProfiles, setPickedProfiles] = useState<Set<string>>(new Set());
  const [found, setFound] = useState<Found>();
  const [busy, setBusy] = useState("");
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget>();
  const [view, setView] = useState<"provider" | "all">("provider");

  const loadHealth = () => {
    void request<ModelHealthMap>("/admin/model/health?hours=24").then(setHealth, () => undefined);
  };

  const run = async <T,>(label: string, action: () => Promise<T>) => {
    try {
      setError("");
      setNotice("");
      setBusy(label);
      return await action();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy("");
    }
  };

  const mutate = async (path: string, init: RequestInit, label = "save") => {
    const next = await run(label, () => request<Catalog>(path, init));
    if (next) setCatalog(next);
    return next;
  };

  useEffect(() => {
    void run("load", () => request<Catalog>("/admin/model/catalog")).then((next) => {
      if (!next) return;
      setCatalog(next);
      setSelectedId(next.connections[0]?.id);
      loadHealth();
      void request<MediaPrice[]>("/admin/model/media-prices")
        .then((items) => setPrices(toPriceMap(items)))
        .catch((reason: Error) => setError(`媒体单价加载失败：${reason.message}`));
    });
  }, []);

  const connections = catalog?.connections ?? [];
  const connectionNames = new Map(connections.map((item) => [item.id, item.name || item.model_base_url]));
  const selected = connections.find((item) => item.id === selectedId);
  const profiles = (catalog?.profiles ?? []).filter((item) => item.connection_id === selected?.id);

  const select = (id: string | "new") => {
    setSelectedId(id);
    setEditing(false);
    setEditingProfile(undefined);
    setManualOpen(false);
    setPickedProfiles(new Set());
    setFound(undefined);
    setError("");
    setNotice("");
    setDraft(emptyDraft);
  };

  const create = async () => {
    const data = Object.fromEntries(Object.entries(draft).filter(([, value]) => value !== ""));
    const before = new Set(connections.map((item) => item.id));
    const next = await mutate("/admin/model/connections", json("POST", data), "create");
    const added = next?.connections.find((item) => !before.has(item.id));
    if (added) {
      select(added.id);
      setNotice("供应商已添加。下一步：获取模型列表或手动添加模型。");
    }
  };

  const discover = async (connection: Connection) => {
    const result = await run("discover", () => request<{ models: string[]; entries: Entry[] }>(`/admin/model/connections/${connection.id}/discover`, { method: "POST" }));
    if (result) setFound({ models: result.models, entries: result.entries, picked: new Set(), query: found?.query ?? "", kind: found?.kind ?? "", publishOnAdd: found?.publishOnAdd ?? false });
  };

  const providerTypes = (entries: Entry[], name: string) => {
    const entry = entries.find((item) => item.id === name);
    return entry?.output_types_source === "provider" ? { output_types: entry.output_types } : {};
  };

  const addModels = async (connection: Connection, names: string[], entries: Entry[] = [], publishImmediately = false) => {
    const latest = await run("add", async () => {
      let next = await request<Catalog>("/admin/model/profiles/batch", json("POST", {
        connection_id: connection.id,
        items: names.map((model_name) => ({ model_name, ...providerTypes(entries, model_name) })),
      }));
      if (publishImmediately) {
        const nameSet = new Set(names);
        const toEnable = next.profiles.filter((item) => item.connection_id === connection.id && nameSet.has(item.model_name) && !item.enabled);
        for (const item of toEnable) {
          next = await request<Catalog>(`/admin/model/profiles/${item.id}`, json("PATCH", { expected_revision: item.revision, enabled: true }));
        }
      }
      return next;
    });
    if (latest) {
      setCatalog(latest);
      setFound(undefined);
      setNotice(publishImmediately ? `已添加并发布 ${names.length} 个模型` : `已添加 ${names.length} 个模型（默认未发布，请在下方开启）`);
    }
  };

  const addManualModel = async (connection: Connection) => {
    const trimmed = manualModel.trim();
    if (!trimmed) return;
    const latest = await run("manual-add", () =>
      request<Catalog>("/admin/model/profiles", json("POST", {
        connection_id: connection.id,
        model_name: trimmed,
        output_types: [manualType],
      })),
    );
    if (latest) {
      setCatalog(latest);
      setManualModel("");
      setManualOpen(false);
      setNotice(`已添加模型 ${trimmed}（默认未发布）`);
    }
  };

  const batchTogglePublish = async (picked: Profile[], enabled: boolean) => {
    const targets = picked.filter((item) => item.enabled !== enabled);
    if (!targets.length) {
      setPickedProfiles(new Set());
      return;
    }
    const latest = await run("batch-publish", async () => {
      let next: Catalog | undefined;
      for (const item of targets) {
        next = await request<Catalog>(`/admin/model/profiles/${item.id}`, json("PATCH", { expected_revision: item.revision, enabled }));
      }
      return next;
    });
    if (latest) {
      setCatalog(latest);
      setPickedProfiles(new Set());
      setNotice(`已批量${enabled ? "发布" : "停用"} ${targets.length} 个模型`);
    }
  };

  const testProfile = async (profile: Profile) => {
    const result = await run(`test:${profile.id}`, () => request<ModelTestResult>(`/admin/model/profiles/${profile.id}/test`, { method: "POST" }));
    if (result) {
      setTestResults((prev) => ({ ...prev, [profile.id]: result }));
      loadHealth();
    }
  };

  // 测试接口会真实请求上游，逐个串行执行以免短时间打满供应商限流。
  const testAll = async (targets: Profile[]) => {
    const results = await run("test-all", async () => {
      const next: Record<string, ModelTestResult> = {};
      for (const item of targets) next[item.id] = await request<ModelTestResult>(`/admin/model/profiles/${item.id}/test`, { method: "POST" });
      return next;
    });
    if (!results) return;
    setTestResults((prev) => ({ ...prev, ...results }));
    const passed = Object.values(results).filter((item) => item.ok).length;
    setNotice(`已测试 ${targets.length} 个模型：${passed} 个通过，${targets.length - passed} 个失败`);
    loadHealth();
  };

  const confirmDelete = async () => {
    if (!confirmTarget) return;
    if (confirmTarget.kind === "connection") {
      const target = confirmTarget.connection;
      setConfirmTarget(undefined);
      const next = await mutate(`/admin/model/connections/${target.id}?expected_revision=${target.revision}`, { method: "DELETE" }, "remove");
      if (next) select(next.connections[0]?.id ?? "new");
      return;
    }
    const target = confirmTarget.profile;
    setConfirmTarget(undefined);
    const next = await mutate(`/admin/model/profiles/${target.id}?expected_revision=${target.revision}`, { method: "DELETE" }, "remove-profile");
    if (next) setNotice(`已删除模型 ${target.model_name}`);
  };

  const choices = (purpose: keyof typeof PURPOSE_LABELS) => (catalog?.profiles ?? []).filter((profile) => profile.enabled && profile.supported_purposes.includes(purpose) && connections.find((item) => item.id === profile.connection_id)?.enabled);
  const connectionForm = (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        if (!selected) return void create();
        const { api_key, ...rest } = draft;
        void mutate(`/admin/model/connections/${selected.id}`, json("PATCH", { expected_revision: selected.revision, ...rest, ...(api_key ? { api_key } : {}) })).then((next) => { if (next) { setDraft(emptyDraft); setEditing(false); setNotice("供应商配置已保存"); } });
      }}
    >
      {!selected && (
        <label>供应商预设
          <select
            value=""
            onChange={(event) => {
              const preset = PRESETS.find((item) => item.name === event.target.value);
              if (event.target.value === CUSTOM) setDraft({ ...draft, name: "", model_base_url: "", model_protocol: "openai" });
              if (preset) setDraft({ ...draft, name: preset.name, model_base_url: preset.url, model_protocol: preset.protocol });
            }}
          >
            <option value="">选择供应商…</option>
            <option value={CUSTOM}>自定义（第三方 / 中转，填写地址与协议）</option>
            {PRESETS.map((item) => <option key={item.name}>{item.name}</option>)}
          </select>
        </label>
      )}
      <label>名称<input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
      <label>Base URL<input required placeholder="如 https://example.com/v1" value={draft.model_base_url} onChange={(event) => setDraft({ ...draft, model_base_url: event.target.value })} /></label>
      <label>协议
        <select value={draft.model_protocol} onChange={(event) => setDraft({ ...draft, model_protocol: event.target.value })}>
          {PROTOCOLS.map((item) => <option key={item}>{item}</option>)}
        </select>
      </label>
      <label>API Key<input type="password" required={selected !== undefined && draft.model_base_url !== selected?.model_base_url} autoComplete="new-password" placeholder={selected ? "留空表示不修改；修改地址时必须重新填写" : ""} value={draft.api_key} onChange={(event) => setDraft({ ...draft, api_key: event.target.value })} /></label>
      <div className="row">
        <button className="primary-inline" disabled={Boolean(busy)}>{selected ? "保存" : "添加供应商"}</button>
        {selected && <button type="button" onClick={() => { setDraft(emptyDraft); setEditing(false); }}>取消</button>}
      </div>
    </form>
  );

  const detail = selected && (
    <>
      <section className="panel">
        <div className="panel-header">
          <h3>{selected.name || "未命名供应商"}</h3>
          <StatusBadge tone={selected.enabled ? "success" : "neutral"}>{selected.enabled ? "已启用" : "已停用"}</StatusBadge>
          <span className="spacer" />
          <label className="inline">
            <input
              type="checkbox"
              checked={selected.enabled}
              onChange={(event) => void mutate(`/admin/model/connections/${selected.id}`, json("PATCH", { expected_revision: selected.revision, enabled: event.target.checked }))}
            /> 启用供应商
          </label>
        </div>
        {editing ? connectionForm : (
          <>
            <dl>
              <dt>地址</dt><dd>{selected.model_base_url}</dd>
              <dt>协议</dt><dd>{selected.model_protocol}</dd>
              <dt>密钥</dt><dd>{selected.api_key_configured ? "已配置" : "未配置"}</dd>
            </dl>
            <div className="row">
              <button type="button" onClick={() => { setDraft({ name: selected.name, model_base_url: selected.model_base_url, model_protocol: selected.model_protocol, api_key: "" }); setEditing(true); }}>编辑</button>
              <button type="button" disabled={busy === "discover"} onClick={() => void discover(selected)}>测试连接并获取模型</button>
              <button type="button" className="danger" onClick={() => setConfirmTarget({ kind: "connection", connection: selected })}>删除供应商</button>
            </div>
          </>
        )}
      </section>

      {found && (() => {
        const added = new Set(profiles.map((item) => item.model_name));
        const query = found.query.trim().toLowerCase();
        const typesOf = (name: string) => found.entries.find((item) => item.id === name)?.output_types ?? [];
        const shown = found.models.filter((name) => name.toLowerCase().includes(query) && (!found.kind || (found.kind === "unknown" ? !typesOf(name).length : typesOf(name).includes(found.kind))));
        const exact = found.query.trim();
        return (
          <section className="panel">
            <div className="panel-header">
              <h3>选择模型 <small className="muted">上游返回 {found.models.length} 个</small></h3>
              <span className="spacer" />
              <label className="inline">
                <input
                  type="checkbox"
                  checked={found.publishOnAdd}
                  onChange={(event) => setFound({ ...found, publishOnAdd: event.target.checked })}
                /> 添加后立即发布
              </label>
            </div>
            <div className="row">
              <select value={found.kind} onChange={(event) => setFound({ ...found, kind: event.target.value })}>
                <option value="">全部类型</option>
                {Object.entries(TYPE_LABELS).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
                <option value="unknown">未识别</option>
              </select>
              <input placeholder="搜索或输入模型 ID" value={found.query} onChange={(event) => setFound({ ...found, query: event.target.value })} />
              <button type="button" onClick={() => setFound({ ...found, picked: new Set(shown.filter((name) => !added.has(name))) })}>全选当前结果</button>
              <button type="button" onClick={() => setFound({ ...found, picked: new Set() })}>清空选择</button>
              <button type="button" onClick={() => void discover(selected)}>刷新</button>
              <span className="spacer" />
              <button type="button" className="primary-inline" disabled={!found.picked.size || Boolean(busy)} onClick={() => void addModels(selected, [...found.picked], found.entries, found.publishOnAdd)}>添加所选（{found.picked.size}）</button>
              <button type="button" onClick={() => setFound(undefined)}>关闭</button>
            </div>
            {exact && !found.models.includes(exact) && (
              <p>列表中没有 “{exact}”？ <button type="button" onClick={() => void addModels(selected, [exact], [], found.publishOnAdd)}>按此 ID 手动添加</button></p>
            )}
            <ul className="picker">
              {shown.map((name) => (
                <li key={name}>
                  <label>
                    <input
                      type="checkbox"
                      disabled={added.has(name)}
                      checked={added.has(name) || found.picked.has(name)}
                      onChange={(event) => {
                        const picked = new Set(found.picked);
                        if (event.target.checked) picked.add(name); else picked.delete(name);
                        setFound({ ...found, picked });
                      }}
                    /> {name} <StatusBadge>{typeText(typesOf(name))}</StatusBadge>{added.has(name) ? "（已添加）" : ""}
                  </label>
                </li>
              ))}
            </ul>
          </section>
        );
      })()}

      <section className="panel">
        <div className="panel-header">
          <h3>模型 <small className="muted">{profiles.length} 个</small></h3>
          <span className="spacer" />
          <button type="button" className="small" onClick={() => setManualOpen(!manualOpen)}><Icon name="plus" /> 手动添加模型</button>
          {profiles.length > 0 && (
            <button type="button" className="small" disabled={Boolean(busy)} onClick={() => void testAll(profiles)}>{busy === "test-all" ? "测试中…" : "测试全部"}</button>
          )}
          <button type="button" className="small" onClick={loadHealth}><Icon name="refresh" /> 刷新健康统计</button>
          {!found && <button type="button" className="small" onClick={() => void discover(selected)}>获取模型列表</button>}
        </div>

        {manualOpen && (
          <form
            className="row inline-add-bar"
            onSubmit={(event) => {
              event.preventDefault();
              void addManualModel(selected);
            }}
          >
            <input aria-label="手动模型 ID" placeholder="输入模型 ID（如 gpt-4.1）" value={manualModel} onChange={(event) => setManualModel(event.target.value)} required />
            <select aria-label="手动模型类型" value={manualType} onChange={(event) => setManualType(event.target.value as "chat" | "image" | "video")}>
              <option value="chat">对话</option>
              <option value="image">生图</option>
              <option value="video">视频</option>
            </select>
            <button type="submit" className="primary-inline small" disabled={!manualModel.trim() || Boolean(busy)}>添加</button>
            <button type="button" className="small" onClick={() => setManualOpen(false)}>取消</button>
          </form>
        )}

        {pickedProfiles.size > 0 && (
          <div className="row inline-add-bar">
            <span>已选中 {pickedProfiles.size} 个模型</span>
            <button type="button" className="small" disabled={Boolean(busy)} onClick={() => void batchTogglePublish(profiles.filter((item) => pickedProfiles.has(item.id)), true)}>批量发布</button>
            <button type="button" className="small" disabled={Boolean(busy)} onClick={() => void batchTogglePublish(profiles.filter((item) => pickedProfiles.has(item.id)), false)}>批量停用</button>
            <button type="button" className="small ghost" onClick={() => setPickedProfiles(new Set())}>取消选择</button>
          </div>
        )}

        {!profiles.length && <EmptyState title="还没有模型" description="点击“获取模型列表”从上游选择，或点“手动添加模型”直接录入模型 ID。" />}
        {!selected.api_key_configured && selected.model_protocol !== "ollama" && profiles.some((profile) => visionLabel(profile) === "图像理解待确认") && (
          <p className="muted">如果此供应商需要 API Key，请在上方点“编辑”并保存密钥。保存后会自动检测尚未确认的对话模型。</p>
        )}
        {profiles.length > 0 && (
          <div className="table-wrap">
            <table className="card-table">
              <thead>
                <tr>
                  <th className="cell-select">
                    <input
                      type="checkbox"
                      aria-label="全选模型"
                      checked={profiles.length > 0 && profiles.every((item) => pickedProfiles.has(item.id))}
                      onChange={(event) => setPickedProfiles(event.target.checked ? new Set(profiles.map((item) => item.id)) : new Set())}
                    />
                  </th>
                  <th>模型与近 24h 健康</th>
                  <th>发布状态</th>
                  <th>默认用途</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {profiles.map((profile) => {
                  const stat = health[profile.id];
                  const testResult = testResults[profile.id];
                  return (
                    <tr key={profile.id}>
                      <td className="cell-select">
                        <input
                          type="checkbox"
                          aria-label={`选择 ${profile.model_name}`}
                          checked={pickedProfiles.has(profile.id)}
                          onChange={(event) => {
                            const next = new Set(pickedProfiles);
                            if (event.target.checked) next.add(profile.id); else next.delete(profile.id);
                            setPickedProfiles(next);
                          }}
                        />
                      </td>
                      <td className="cell-main">
                        <div className="row">
                          <strong>{profile.model_name}</strong>
                          <StatusBadge>{typeText(profile.output_types)}</StatusBadge>
                          <StatusBadge tone={profile.supported_purposes.includes("vision") ? "success" : "neutral"}>{visionLabel(profile)}</StatusBadge>
                          {testResult && (
                            <StatusBadge tone={testResult.ok ? "success" : "danger"}>
                              {testResult.ok ? `测试通过 ${testResult.latency_ms}ms` : `测试失败：${testResult.message}`}
                            </StatusBadge>
                          )}
                          {missingPrice(profile, prices) && <StatusBadge tone="warning">未定价，不计费用</StatusBadge>}
                        </div>
                        <div className="muted">
                          上下文 {profile.context_limit ?? "默认"} · 推理 {profile.reasoning_effort ?? "默认"} · {priceSummary(profile, prices)}
                        </div>
                        {stat && stat.calls > 0 && (
                          <div className="muted">
                            24h: {stat.calls} 次调用 · 成功率 {stat.success_rate ?? "-"}% · 平均 {stat.avg_latency_ms ?? "-"} ms
                            {stat.error_breakdown.length > 0 && ` · 异常: ${stat.error_breakdown.map((item) => `${item.label}(${item.count})`).join("、")}`}
                            {stat.last_error_at ? ` · 最近失败 ${formatTime(stat.last_error_at)}` : ""}
                          </div>
                        )}
                      </td>
                      <td data-label="发布状态">
                        <label className="inline">
                          <input
                            type="checkbox"
                            checked={profile.enabled}
                            onChange={(event) => void mutate(`/admin/model/profiles/${profile.id}`, json("PATCH", { expected_revision: profile.revision, enabled: event.target.checked }))}
                          /> 发布给用户
                        </label>
                      </td>
                      <td data-label="默认用途">
                        <div className="row">
                          {(Object.keys(PURPOSE_LABELS) as (keyof typeof PURPOSE_LABELS)[]).filter((purpose) => catalog?.purpose_defaults[purpose] === profile.id).map((purpose) => (
                            <StatusBadge key={purpose} tone="success">{PURPOSE_LABELS[purpose]}默认</StatusBadge>
                          ))}
                        </div>
                      </td>
                      <td data-label="操作" className="cell-actions">
                        <div className="row">
                          <button type="button" className="small" disabled={busy === `test:${profile.id}`} onClick={() => void testProfile(profile)}>
                            {busy === `test:${profile.id}` ? "测试中…" : "测试"}
                          </button>
                          <button type="button" className="small" onClick={() => setEditingProfile(profile)}>编辑</button>
                          <button type="button" className="small danger" disabled={Boolean(busy)} onClick={() => setConfirmTarget({ kind: "profile", profile })}>删除</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted">仅“已启用”供应商下“已发布”的模型对用户可见；新添加的模型默认未发布。</p>
      </section>
    </>
  );

  if (busy === "load" && !catalog) return <LoadingBlock text="正在加载模型目录…" />;

  return (
    <div className="stack-column">
      <Toast tone={error ? "error" : "success"} message={error || notice} onClose={() => { setError(""); setNotice(""); }} />

      <div className="row">
        <div className="tabs" role="tablist" aria-label="模型视图">
          {([["provider", "按供应商"], ["all", "全部模型"]] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={view === key}
              className={`tab-btn ${view === key ? "active" : ""}`}
              onClick={() => { setView(key); setPickedProfiles(new Set()); }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {view === "all" && catalog ? (
        <AllModelsTable
          catalog={catalog}
          health={health}
          prices={prices}
          testResults={testResults}
          busy={busy}
          picked={pickedProfiles}
          onPick={setPickedProfiles}
          onToggle={(profile, enabled) => void mutate(`/admin/model/profiles/${profile.id}`, json("PATCH", { expected_revision: profile.revision, enabled }))}
          onTest={(targets) => void testAll(targets)}
          onEdit={setEditingProfile}
          onBatchPublish={(targets, enabled) => void batchTogglePublish(targets, enabled)}
        />
      ) : (
      <div className="split">
        <aside className="provider-sidebar">
          <button type="button" className="primary" onClick={() => select("new")}><Icon name="plus" /> 添加供应商</button>
          <ul className="providers">
            {connections.map((item) => (
              <li key={item.id}>
                <button type="button" className={item.id === selectedId ? "active" : ""} onClick={() => select(item.id)}>
                  <strong>{item.name || item.model_base_url}</strong>
                  <small>{(catalog?.profiles ?? []).filter((profile) => profile.connection_id === item.id).length} 个模型 · {(catalog?.profiles ?? []).filter((profile) => profile.connection_id === item.id && profile.enabled).length} 个已发布{item.enabled ? "" : " · 供应商已停用"}</small>
                </button>
              </li>
            ))}
          </ul>
          {catalog && !connections.length && <p className="muted">还没有供应商。</p>}
        </aside>
        <div className="stack-column">
          {catalog && (
            <section className="panel purpose-defaults">
              <div className="panel-header">
                <h3>平台默认模型 <small className="muted">用户没有自己设置时使用；只列出已发布且支持该用途的模型</small></h3>
              </div>
              <div className="stack">
                {(Object.keys(PURPOSE_LABELS) as (keyof typeof PURPOSE_LABELS)[]).map((purpose) => (
                  <label key={purpose}>{PURPOSE_LABELS[purpose]}
                    <select
                      value={catalog.purpose_defaults[purpose] ?? ""}
                      disabled={Boolean(busy)}
                      onChange={(event) => void mutate(`/admin/model/defaults/${purpose}`, json("POST", { profile_id: event.target.value || null, expected_version: catalog.purpose_version }))}
                    >
                      <option value="">{choices(purpose).length ? "未设置" : purpose === "vision" ? "暂无可选：需要已发布且支持图片输入的对话模型" : "暂无可选：先发布模型"}</option>
                      {choices(purpose).map((profile) => <option key={profile.id} value={profile.id}>{profile.model_name} · {connectionNames.get(profile.connection_id)}</option>)}
                    </select>
                  </label>
                ))}
              </div>
            </section>
          )}
          {selectedId === "new" && <section className="panel"><h3>添加模型供应商</h3>{connectionForm}</section>}
          {detail}
          {!selectedId && <EmptyState title="未选择供应商" description="选择左侧供应商查看和管理模型，或添加新的供应商。" />}
        </div>
      </div>
      )}

      <Modal open={Boolean(editingProfile)} title={`编辑模型 · ${editingProfile?.model_name ?? ""}`} wide onClose={() => setEditingProfile(undefined)}>
        {editingProfile && (
            <form
              className="stack"
              onSubmit={async (event) => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                const limit = String(data.get("context_limit") ?? "").trim();
                const effort = String(data.get("reasoning_effort") ?? "");
                const priceIn = String(data.get("price_per_million_input") ?? "").trim();
                const priceOut = String(data.get("price_per_million_output") ?? "").trim();
                const temperature = String(data.get("temperature") ?? "").trim();
                const maxOutput = String(data.get("max_output_tokens") ?? "").trim();
                const capabilities = Object.fromEntries(CAPABILITIES.map(([key]) => [key, data.get(key)]));
                // 单价存在平台库，单独保存；先存单价，失败时档案版本号不变，可直接重试。
                for (const { kind } of mediaKinds(editingProfile)) {
                  const value = String(data.get(`media_price_${kind}`) ?? "").trim();
                  const price = value ? Number(value) : null;
                  if (price === (prices?.[`${editingProfile.id}:${kind}`] ?? null)) continue;
                  const saved = await run("save", () => request<MediaPrice[]>(`/admin/model/media-prices/${editingProfile.id}`, json("PUT", { kind, unit_price_usd: price })));
                  if (!saved) return;
                  setPrices(toPriceMap(saved));
                }
                void mutate(`/admin/model/profiles/${editingProfile.id}`, json("PATCH", {
                  expected_revision: editingProfile.revision,
                  context_limit: limit ? Number(limit) : null,
                  reasoning_effort: effort || null,
                  price_per_million_input: priceIn ? Number(priceIn) : null,
                  price_per_million_output: priceOut ? Number(priceOut) : null,
                  // parameters 会整体替换：保留视频参数，留空的采样参数不传以恢复上游默认值。
                  parameters: {
                    ...Object.fromEntries(Object.entries(editingProfile.parameters ?? {}).filter(([key]) => key === "video")),
                    ...(temperature ? { temperature: Number(temperature) } : {}),
                    ...(maxOutput ? { max_output_tokens: Number(maxOutput) } : {}),
                  },
                  capabilities,
                })).then((next) => {
                  if (next) {
                    setEditingProfile(undefined);
                    setNotice("模型参数已保存");
                  }
                });
              }}
            >
              <div className="form-grid-2">
                <label>上下文长度<input name="context_limit" type="number" min={1} defaultValue={editingProfile.context_limit ?? ""} /></label>
                <label>推理强度
                  <select name="reasoning_effort" defaultValue={editingProfile.reasoning_effort ?? ""}>
                    <option value="">默认</option>
                    {["low", "medium", "high"].map((item) => <option key={item}>{item}</option>)}
                  </select>
                </label>
                <label>输入单价 ($/1M tokens)<input name="price_per_million_input" type="number" min={0} step="any" placeholder="如 2.5" defaultValue={editingProfile.price_per_million_input ?? ""} /></label>
                <label>输出单价 ($/1M tokens)<input name="price_per_million_output" type="number" min={0} step="any" placeholder="如 10" defaultValue={editingProfile.price_per_million_output ?? ""} /></label>
                {mediaKinds(editingProfile).map(({ kind, label }) => (
                  <label key={kind}>{label}<input name={`media_price_${kind}`} type="number" min={0} step="any" placeholder="未定价" defaultValue={prices?.[`${editingProfile.id}:${kind}`] ?? ""} /></label>
                ))}
                {(editingProfile.output_types ?? ["chat"]).includes("chat") && (
                  <>
                    <label>温度 (temperature)<input name="temperature" type="number" min={0} max={2} step="any" placeholder="默认" defaultValue={editingProfile.parameters?.temperature ?? ""} /></label>
                    <label>最大输出 Token<input name="max_output_tokens" type="number" min={1} step={1} placeholder="默认" defaultValue={editingProfile.parameters?.max_output_tokens ?? ""} /></label>
                  </>
                )}
              </div>
              <div className="form-grid-2">
                {CAPABILITIES.map(([key, label]) => (
                  <label key={key}>{label}
                    <select name={key} defaultValue={editingProfile.capabilities?.[key] ?? "unknown"}>
                      {LEVELS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
                    </select>
                  </label>
                ))}
              </div>
              <div className="row end modal-actions">
                <button type="button" onClick={() => setEditingProfile(undefined)}>取消</button>
                <button className="primary-inline" disabled={Boolean(busy)}>保存</button>
              </div>
            </form>
        )}
      </Modal>

      <ConfirmDialog
        open={Boolean(confirmTarget)}
        danger
        busy={Boolean(busy)}
        title={confirmTarget?.kind === "connection" ? "确认删除供应商" : "确认删除模型"}
        description={
          confirmTarget?.kind === "connection"
            ? `确定删除供应商“${confirmTarget.connection.name || confirmTarget.connection.model_base_url}”及其全部模型？已把其模型设为默认的用户会回退到其他模型。`
            : confirmTarget
            ? `确定删除模型“${confirmTarget.profile.model_name}”？历史调用统计会保留，但平台目录将不再展示该模型。`
            : ""
        }
        confirmText="确认删除"
        onCancel={() => setConfirmTarget(undefined)}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
