import { useEffect, useState } from "react";
import { Catalog, Connection, FallbackPolicy, ModelHealthMap, ModelTestResult, Profile, request } from "./api";
import { Banner, ConfirmDialog, EmptyState, Icon, LoadingBlock, StatusBadge, Toast, formatTime } from "./ui";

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
const PURPOSE_LABELS = { chat: "对话", image: "生图", vision: "图像理解" };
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

function priceSummary(profile: Profile) {
  const input = profile.price_per_million_input;
  const output = profile.price_per_million_output;
  if (input == null && output == null) return "未设定价";
  return `输入 $${input ?? "-"} / 输出 $${output ?? "-"} (每百万 token)`;
}

const json = (method: string, body: unknown) => ({ method, body: JSON.stringify(body) });

function OrderedFallbackList({
  title,
  limit,
  selectedIds,
  choices,
  connectionNames,
  onChange,
}: {
  title: string;
  limit: number;
  selectedIds: string[];
  choices: Profile[];
  connectionNames: Map<string, string>;
  onChange: (next: string[]) => void;
}) {
  const available = choices.filter((item) => !selectedIds.includes(item.id));
  const labelOf = (id: string) => {
    const profile = choices.find((item) => item.id === id);
    if (!profile) return id;
    const conn = connectionNames.get(profile.connection_id);
    return conn ? `${profile.model_name} · ${conn}` : profile.model_name;
  };
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= selectedIds.length) return;
    const copy = [...selectedIds];
    [copy[index], copy[target]] = [copy[target], copy[index]];
    onChange(copy);
  };

  return (
    <div className="stack">
      <strong>{title} <small className="muted">按顺序优先降级（最多 {limit} 个）</small></strong>
      {selectedIds.length > 0 && (
        <ol className="ordered-list">
          {selectedIds.map((id, idx) => (
            <li key={id} className="ordered-item">
              <StatusBadge tone="info">#{idx + 1}</StatusBadge>
              <span>{labelOf(id)}</span>
              <span className="spacer" />
              <button type="button" className="small" disabled={idx === 0} onClick={() => move(idx, -1)}>上移</button>
              <button type="button" className="small" disabled={idx === selectedIds.length - 1} onClick={() => move(idx, 1)}>下移</button>
              <button type="button" className="small danger" onClick={() => onChange(selectedIds.filter((item) => item !== id))}>移除</button>
            </li>
          ))}
        </ol>
      )}
      {selectedIds.length < limit && (
        <select
          aria-label={`添加${title}`}
          value=""
          onChange={(event) => {
            if (event.target.value) onChange([...selectedIds, event.target.value]);
          }}
        >
          <option value="">{available.length ? "选择并添加到末尾…" : "暂无更多可选模型"}</option>
          {available.map((profile) => (
            <option key={profile.id} value={profile.id}>{labelOf(profile.id)}</option>
          ))}
        </select>
      )}
    </div>
  );
}

export function ModelsPage() {
  const [subTab, setSubTab] = useState<"suppliers" | "fallbacks">("suppliers");
  const [catalog, setCatalog] = useState<Catalog>();
  const [health, setHealth] = useState<ModelHealthMap>({});
  const [fallback, setFallback] = useState<FallbackPolicy>();
  const [testResults, setTestResults] = useState<Record<string, ModelTestResult>>({});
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

  const loadHealth = () => {
    void request<ModelHealthMap>("/admin/model/health?hours=24").then(setHealth, () => undefined);
  };

  const loadFallbacks = () => {
    void request<FallbackPolicy>("/admin/model/fallbacks").then((data) => {
      if (data && Array.isArray(data.fallback_profile_ids)) setFallback(data);
    }, () => undefined);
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
      loadFallbacks();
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

  const batchTogglePublish = async (enabled: boolean) => {
    const targets = profiles.filter((item) => pickedProfiles.has(item.id) && item.enabled !== enabled);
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
  const chatChoices = choices("chat");

  const saveFallbacks = async () => {
    if (!fallback) return;
    const saved = await run("fallbacks", () =>
      request<FallbackPolicy>("/admin/model/fallbacks", json("PUT", {
        expected_revision: fallback.revision,
        enabled: fallback.enabled,
        fallback_profile_ids: fallback.fallback_profile_ids,
        context_window_profile_ids: fallback.context_window_profile_ids,
        content_policy_profile_ids: fallback.content_policy_profile_ids,
        retry_policy: fallback.retry_policy,
        allowed_fails: fallback.allowed_fails,
        cooldown_seconds: fallback.cooldown_seconds,
      })),
    );
    if (saved) {
      setFallback(saved);
      setNotice("平台备用路由配置已保存");
    }
  };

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
            <button type="button" className="small" disabled={Boolean(busy)} onClick={() => void batchTogglePublish(true)}>批量发布</button>
            <button type="button" className="small" disabled={Boolean(busy)} onClick={() => void batchTogglePublish(false)}>批量停用</button>
            <button type="button" className="small ghost" onClick={() => setPickedProfiles(new Set())}>取消选择</button>
          </div>
        )}

        {!profiles.length && <EmptyState title="还没有模型" description="点击“获取模型列表”从上游选择，或点“手动添加模型”直接录入模型 ID。" />}
        {!selected.api_key_configured && selected.model_protocol !== "ollama" && profiles.some((profile) => visionLabel(profile) === "图像理解待确认") && (
          <p className="muted">如果此供应商需要 API Key，请在上方点“编辑”并保存密钥。保存后会自动检测尚未确认的对话模型。</p>
        )}
        {profiles.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>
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
                      <td>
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
                      <td>
                        <div className="row">
                          <strong>{profile.model_name}</strong>
                          <StatusBadge>{typeText(profile.output_types)}</StatusBadge>
                          <StatusBadge tone={profile.supported_purposes.includes("vision") ? "success" : "neutral"}>{visionLabel(profile)}</StatusBadge>
                          {testResult && (
                            <StatusBadge tone={testResult.ok ? "success" : "danger"}>
                              {testResult.ok ? `测试通过 ${testResult.latency_ms}ms` : `测试失败：${testResult.message}`}
                            </StatusBadge>
                          )}
                        </div>
                        <div className="muted">
                          上下文 {profile.context_limit ?? "默认"} · 推理 {profile.reasoning_effort ?? "默认"} · {priceSummary(profile)}
                        </div>
                        {stat && stat.calls > 0 && (
                          <div className="muted">
                            24h: {stat.calls} 次调用 · 成功率 {stat.success_rate ?? "-"}% · 平均 {stat.avg_latency_ms ?? "-"} ms
                            {stat.error_breakdown.length > 0 && ` · 异常: ${stat.error_breakdown.map((item) => `${item.label}(${item.count})`).join("、")}`}
                            {stat.last_error_at ? ` · 最近失败 ${formatTime(stat.last_error_at)}` : ""}
                          </div>
                        )}
                      </td>
                      <td>
                        <label className="inline">
                          <input
                            type="checkbox"
                            checked={profile.enabled}
                            onChange={(event) => void mutate(`/admin/model/profiles/${profile.id}`, json("PATCH", { expected_revision: profile.revision, enabled: event.target.checked }))}
                          /> 发布给用户
                        </label>
                      </td>
                      <td>
                        <div className="row">
                          {(Object.keys(PURPOSE_LABELS) as (keyof typeof PURPOSE_LABELS)[]).filter((purpose) => catalog?.purpose_defaults[purpose] === profile.id).map((purpose) => (
                            <StatusBadge key={purpose} tone="success">{PURPOSE_LABELS[purpose]}默认</StatusBadge>
                          ))}
                        </div>
                      </td>
                      <td>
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
      <div className="row">
        <div className="tabs" role="tablist" aria-label="模型管理视图">
          <button type="button" role="tab" aria-selected={subTab === "suppliers"} className={`tab-btn ${subTab === "suppliers" ? "active" : ""}`} onClick={() => setSubTab("suppliers")}>
            供应商与模型
          </button>
          <button type="button" role="tab" aria-selected={subTab === "fallbacks"} className={`tab-btn ${subTab === "fallbacks" ? "active" : ""}`} onClick={() => setSubTab("fallbacks")}>
            备用降级路由
          </button>
        </div>
      </div>

      <Banner tone="error" message={error} onClose={() => setError("")} />
      <Banner tone="success" message={notice} onClose={() => setNotice("")} />
      <Toast tone={error ? "error" : "success"} message={error || notice} onClose={() => { setError(""); setNotice(""); }} />

      {subTab === "suppliers" ? (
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
              <section className="panel">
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
      ) : (
        <section className="panel">
          <div className="panel-header">
            <h3>平台备用路由（自动降级） <small className="muted">用户未自设备用路由时，对平台对话模型自动生效</small></h3>
          </div>
          {!fallback ? <LoadingBlock text="正在加载备用路由策略…" /> : (
            <div className="stack-column">
              <label className="inline">
                <input
                  type="checkbox"
                  checked={fallback.enabled}
                  onChange={(event) => setFallback({ ...fallback, enabled: event.target.checked })}
                />
                启用平台故障自动降级
              </label>
              <OrderedFallbackList
                title="通用备用模型"
                limit={5}
                selectedIds={fallback.fallback_profile_ids}
                choices={chatChoices}
                connectionNames={connectionNames}
                onChange={(next) => setFallback({ ...fallback, fallback_profile_ids: next })}
              />
              <OrderedFallbackList
                title="上下文超限备用"
                limit={2}
                selectedIds={fallback.context_window_profile_ids}
                choices={chatChoices}
                connectionNames={connectionNames}
                onChange={(next) => setFallback({ ...fallback, context_window_profile_ids: next })}
              />
              <OrderedFallbackList
                title="内容策略备用"
                limit={2}
                selectedIds={fallback.content_policy_profile_ids}
                choices={chatChoices}
                connectionNames={connectionNames}
                onChange={(next) => setFallback({ ...fallback, content_policy_profile_ids: next })}
              />
              <div className="form-grid-2">
                <label>超时重试次数 (0-3)
                  <input
                    type="number" min={0} max={3}
                    value={fallback.retry_policy.timeout}
                    onChange={(event) => setFallback({ ...fallback, retry_policy: { ...fallback.retry_policy, timeout: Number(event.target.value || 0) } })}
                  />
                </label>
                <label>限流重试次数 (0-3)
                  <input
                    type="number" min={0} max={3}
                    value={fallback.retry_policy.rate_limit}
                    onChange={(event) => setFallback({ ...fallback, retry_policy: { ...fallback.retry_policy, rate_limit: Number(event.target.value || 0) } })}
                  />
                </label>
                <label>服务异常重试次数 (0-3)
                  <input
                    type="number" min={0} max={3}
                    value={fallback.retry_policy.server_error}
                    onChange={(event) => setFallback({ ...fallback, retry_policy: { ...fallback.retry_policy, server_error: Number(event.target.value || 0) } })}
                  />
                </label>
                <label>连续失败熔断阈值
                  <input
                    type="number" min={1} max={20}
                    value={fallback.allowed_fails}
                    onChange={(event) => setFallback({ ...fallback, allowed_fails: Number(event.target.value || 3) })}
                  />
                </label>
                <label>熔断冷却时间 (秒)
                  <input
                    type="number" min={0} max={3600}
                    value={fallback.cooldown_seconds}
                    onChange={(event) => setFallback({ ...fallback, cooldown_seconds: Number(event.target.value || 60) })}
                  />
                </label>
              </div>
              <div className="row">
                <button type="button" className="primary-inline" disabled={Boolean(busy)} onClick={() => void saveFallbacks()}>
                  {busy === "fallbacks" ? "保存中…" : "保存备用路由"}
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {editingProfile && (
        <div className="modal-backdrop" role="presentation" onClick={() => setEditingProfile(undefined)}>
          <div className="modal-card wide" role="dialog" aria-modal="true" aria-labelledby="edit-profile-title" onClick={(event) => event.stopPropagation()}>
            <h3 id="edit-profile-title">编辑模型 · {editingProfile.model_name}</h3>
            <form
              className="stack"
              onSubmit={(event) => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                const limit = String(data.get("context_limit") ?? "").trim();
                const effort = String(data.get("reasoning_effort") ?? "");
                const priceIn = String(data.get("price_per_million_input") ?? "").trim();
                const priceOut = String(data.get("price_per_million_output") ?? "").trim();
                const capabilities = Object.fromEntries(CAPABILITIES.map(([key]) => [key, data.get(key)]));
                void mutate(`/admin/model/profiles/${editingProfile.id}`, json("PATCH", {
                  expected_revision: editingProfile.revision,
                  ...(limit ? { context_limit: Number(limit) } : {}),
                  ...(effort ? { reasoning_effort: effort } : {}),
                  price_per_million_input: priceIn ? Number(priceIn) : null,
                  price_per_million_output: priceOut ? Number(priceOut) : null,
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
              <div className="row end">
                <button type="button" onClick={() => setEditingProfile(undefined)}>取消</button>
                <button className="primary-inline" disabled={Boolean(busy)}>保存</button>
              </div>
            </form>
          </div>
        </div>
      )}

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
