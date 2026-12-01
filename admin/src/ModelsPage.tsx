import { useEffect, useState } from "react";
import { Catalog, Connection, Profile, request } from "./api";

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
type Found = { models: string[]; entries: Entry[]; picked: Set<string>; query: string; kind: string };
type ProfileDetail = Profile & { context_limit?: number | null; reasoning_effort?: string | null; capabilities?: Record<string, string> };

function visionLabel(profile: ProfileDetail) {
  if (profile.supported_purposes.includes("vision")) return "支持图像理解";
  if (profile.capabilities?.vision === "unsupported") return "图像理解不支持";
  if (profile.output_types?.length && !profile.output_types.includes("chat")) return "图像理解不适用";
  if (profile.capabilities?.vision === "supported" || profile.context_limit != null || profile.capabilities?.streaming === "unsupported") return "图像理解暂不可选";
  return "图像理解待确认";
}

const json = (method: string, body: unknown) => ({ method, body: JSON.stringify(body) });

export function ModelsPage() {
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selectedId, setSelectedId] = useState<string | "new">();
  const [draft, setDraft] = useState(emptyDraft);
  const [editing, setEditing] = useState(false);
  const [editingProfile, setEditingProfile] = useState<string>();
  const [found, setFound] = useState<Found>();
  const [busy, setBusy] = useState("");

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
  useEffect(() => { void run("load", () => request<Catalog>("/admin/model/catalog")).then((next) => { if (!next) return; setCatalog(next); setSelectedId(next.connections[0]?.id); }); }, []);

  const connections = catalog?.connections ?? [];
  const selected = connections.find((item) => item.id === selectedId);
  const profiles = (catalog?.profiles ?? []).filter((item) => item.connection_id === selected?.id) as ProfileDetail[];

  const select = (id: string | "new") => {
    setSelectedId(id);
    setEditing(false);
    setEditingProfile(undefined);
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
      setNotice("供应商已添加。下一步：获取模型列表并添加模型；新增模型默认不发布，需在模型列表中逐个开启。");
    }
  };

  const discover = async (connection: Connection) => {
    const result = await run("discover", () => request<{ models: string[]; entries: Entry[] }>(`/admin/model/connections/${connection.id}/discover`, { method: "POST" }));
    if (result) setFound({ models: result.models, entries: result.entries, picked: new Set(), query: found?.query ?? "", kind: found?.kind ?? "" });
  };

  const providerTypes = (entries: Entry[], name: string) => {
    const entry = entries.find((item) => item.id === name);
    return entry?.output_types_source === "provider" ? { output_types: entry.output_types } : {};
  };

  const addModels = async (connection: Connection, names: string[], entries: Entry[] = []) => {
    const latest = await run("add", async () => {
      let next: Catalog | undefined;
      for (const model_name of names) next = await request<Catalog>("/admin/model/profiles", json("POST", { connection_id: connection.id, model_name, ...providerTypes(entries, model_name) }));
      return next;
    });
    if (latest) {
      setCatalog(latest);
      setFound(undefined);
      setNotice(`已添加 ${names.length} 个模型（默认未发布，请在下方开启）`);
    }
  };

  const remove = async (connection: Connection) => {
    if (!window.confirm(`确定删除供应商“${connection.name}”及其全部模型？已把其模型设为默认的用户会回退到其他模型。`)) return;
    const next = await mutate(`/admin/model/connections/${connection.id}?expected_revision=${connection.revision}`, { method: "DELETE" }, "remove");
    if (next) select(next.connections[0]?.id ?? "new");
  };

  const connectionForm = (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        if (!selected) return void create();
        const { api_key, ...rest } = draft;
        void mutate(`/admin/model/connections/${selected.id}`, json("PATCH", { expected_revision: selected.revision, ...rest, ...(api_key ? { api_key } : {}) })).then((next) => { if (next) { setDraft(emptyDraft); setEditing(false); } });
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
        <button disabled={Boolean(busy)}>{selected ? "保存" : "添加供应商"}</button>
        {selected && <button type="button" onClick={() => { setDraft(emptyDraft); setEditing(false); }}>取消</button>}
      </div>
    </form>
  );

  const choices = (purpose: keyof typeof PURPOSE_LABELS) => (catalog?.profiles ?? []).filter((profile) => profile.enabled && profile.supported_purposes.includes(purpose) && connections.find((item) => item.id === profile.connection_id)?.enabled);

  const profileEditor = (profile: ProfileDetail) => (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const limit = String(data.get("context_limit") ?? "").trim();
        const effort = String(data.get("reasoning_effort") ?? "");
        const capabilities = Object.fromEntries(CAPABILITIES.map(([key]) => [key, data.get(key)]));
        void mutate(`/admin/model/profiles/${profile.id}`, json("PATCH", {
          expected_revision: profile.revision,
          ...(limit ? { context_limit: Number(limit) } : {}),
          ...(effort ? { reasoning_effort: effort } : {}),
          capabilities
        })).then((next) => next && setEditingProfile(undefined));
      }}
    >
      <label>上下文长度<input name="context_limit" type="number" min={1} defaultValue={profile.context_limit ?? ""} /></label>
      <label>推理强度
        <select name="reasoning_effort" defaultValue={profile.reasoning_effort ?? ""}>
          <option value="">默认</option>
          {["low", "medium", "high"].map((item) => <option key={item}>{item}</option>)}
        </select>
      </label>
      {CAPABILITIES.map(([key, label]) => (
        <label key={key}>{label}
          <select name={key} defaultValue={profile.capabilities?.[key] ?? "unknown"}>
            {LEVELS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select>
        </label>
      ))}
      <div className="row">
        <button disabled={Boolean(busy)}>保存</button>
        <button type="button" onClick={() => setEditingProfile(undefined)}>取消</button>
      </div>
    </form>
  );

  const detail = selected && (
    <>
      <section>
        <div className="row">
          <h3>{selected.name || "未命名供应商"}</h3>
          <span className={selected.enabled ? "badge on" : "badge"}>{selected.enabled ? "已启用" : "已停用"}</span>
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
              <button onClick={() => { setDraft({ name: selected.name, model_base_url: selected.model_base_url, model_protocol: selected.model_protocol, api_key: "" }); setEditing(true); }}>编辑</button>
              <button disabled={busy === "discover"} onClick={() => void discover(selected)}>测试连接并获取模型</button>
              <button className="danger" onClick={() => void remove(selected)}>删除供应商</button>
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
          <section>
            <h3>选择模型 <small>上游返回 {found.models.length} 个</small></h3>
            <div className="row">
              <select value={found.kind} onChange={(event) => setFound({ ...found, kind: event.target.value })}>
                <option value="">全部类型</option>
                {Object.entries(TYPE_LABELS).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
                <option value="unknown">未识别</option>
              </select>
              <input placeholder="搜索或输入模型 ID" value={found.query} onChange={(event) => setFound({ ...found, query: event.target.value })} />
              <button onClick={() => setFound({ ...found, picked: new Set(shown.filter((name) => !added.has(name))) })}>全选当前结果</button>
              <button onClick={() => setFound({ ...found, picked: new Set() })}>清空选择</button>
              <button onClick={() => void discover(selected)}>刷新</button>
              <span className="spacer" />
              <button disabled={!found.picked.size || Boolean(busy)} onClick={() => void addModels(selected, [...found.picked], found.entries)}>添加所选（{found.picked.size}）</button>
              <button onClick={() => setFound(undefined)}>关闭</button>
            </div>
            {exact && !found.models.includes(exact) && (
              <p>列表中没有 “{exact}”？ <button onClick={() => void addModels(selected, [exact])}>按此 ID 手动添加</button></p>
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
                    /> {name} <span className="badge">{typeText(typesOf(name))}</span>{added.has(name) ? "（已添加）" : ""}
                  </label>
                </li>
              ))}
            </ul>
          </section>
        );
      })()}

      <section>
        <div className="row">
          <h3>模型 <small>{profiles.length} 个</small></h3>
          <span className="spacer" />
          {!found && <button onClick={() => void discover(selected)}>获取模型列表</button>}
        </div>
        {!profiles.length && <p className="muted">还没有模型。点击“获取模型列表”从上游选择，或输入模型 ID 手动添加。</p>}
        {!selected.api_key_configured && selected.model_protocol !== "ollama" && profiles.some((profile) => visionLabel(profile) === "图像理解待确认") && (
          <p className="muted">如果此供应商需要 API Key，请在上方点“编辑”并保存密钥。保存后会自动检测尚未确认的对话模型。</p>
        )}
        <table>
          <tbody>
            {profiles.map((profile) => (
              <tr key={profile.id}>
                <td>
                  <strong>{profile.model_name}</strong> <span className="badge">{typeText(profile.output_types)}</span>{" "}<span className={profile.supported_purposes.includes("vision") ? "badge on" : "badge"}>{visionLabel(profile)}</span>
                  {editingProfile === profile.id
                    ? profileEditor(profile)
                    : <div className="muted">上下文 {profile.context_limit ?? "默认"} · 推理 {profile.reasoning_effort ?? "默认"}</div>}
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
                  {(Object.keys(PURPOSE_LABELS) as (keyof typeof PURPOSE_LABELS)[]).filter((purpose) => catalog?.purpose_defaults[purpose] === profile.id).map((purpose) => (
                    <span key={purpose} className="badge on">{PURPOSE_LABELS[purpose]}默认</span>
                  ))}
                </td>
                <td><button onClick={() => setEditingProfile(editingProfile === profile.id ? undefined : profile.id)}>编辑</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted">仅“已启用”供应商下“已发布”的模型对用户可见；新添加的模型默认未发布。</p>
      </section>
    </>
  );

  return (
    <div className="split">
      <aside>
        <button className="primary" onClick={() => select("new")}>＋ 添加供应商</button>
        <ul className="providers">
          {connections.map((item) => (
            <li key={item.id}>
              <button className={item.id === selectedId ? "active" : ""} onClick={() => select(item.id)}>
                <strong>{item.name || item.model_base_url}</strong>
                <small>{(catalog?.profiles ?? []).filter((profile) => profile.connection_id === item.id).length} 个模型 · {(catalog?.profiles ?? []).filter((profile) => profile.connection_id === item.id && profile.enabled).length} 个已发布{item.enabled ? "" : " · 供应商已停用"}</small>
              </button>
            </li>
          ))}
        </ul>
        {catalog && !connections.length && <p className="muted">还没有供应商。</p>}
      </aside>
      <div>
        {error && <p className="error">{error}</p>}
        {notice && <p className="notice">{notice}</p>}
        {catalog && (
          <section>
            <h3>平台默认模型 <small>用户没有自己设置时使用；只列出已发布且支持该用途的模型</small></h3>
            <div className="stack">
              {(Object.keys(PURPOSE_LABELS) as (keyof typeof PURPOSE_LABELS)[]).map((purpose) => (
                <label key={purpose}>{PURPOSE_LABELS[purpose]}
                  <select
                    value={catalog.purpose_defaults[purpose] ?? ""}
                    disabled={Boolean(busy)}
                    onChange={(event) => void mutate(`/admin/model/defaults/${purpose}`, json("POST", { profile_id: event.target.value || null, expected_version: catalog.purpose_version }))}
                  >
                    <option value="">{choices(purpose).length ? "未设置" : purpose === "vision" ? "暂无可选：需要已发布且支持图片输入的对话模型" : "暂无可选：先发布模型"}</option>
                    {choices(purpose).map((profile) => <option key={profile.id} value={profile.id}>{profile.model_name} · {connections.find((item) => item.id === profile.connection_id)?.name}</option>)}
                  </select>
                </label>
              ))}
            </div>
          </section>
        )}
        {selectedId === "new" && <section><h3>添加模型供应商</h3>{connectionForm}</section>}
        {detail}
        {!selectedId && <p className="muted">选择左侧供应商查看和管理模型，或添加新的供应商。</p>}
      </div>
    </div>
  );
}
