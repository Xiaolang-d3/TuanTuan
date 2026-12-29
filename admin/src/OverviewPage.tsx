import { useEffect, useState } from "react";
import { Overview, request } from "./api";
import { Banner, LoadingBlock, MetricCard, StatusBadge } from "./ui";

const PURPOSE_LABELS: Record<string, string> = { chat: "对话", image: "生图", vision: "图像理解", video: "视频生成" };

export function OverviewPage({ onNavigate }: { onNavigate: (page: "models" | "users" | "usage" | "system") => void }) {
  const [data, setData] = useState<Overview>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const load = () => {
    setLoading(true);
    setError("");
    request<Overview>("/admin/overview")
      .then(setData, (reason: Error) => setError(reason.message))
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, []);

  if (loading && !data) return <LoadingBlock text="正在加载平台总览…" />;

  return (
    <>
      <Banner tone="error" message={error} onClose={() => setError("")} />
      {data && (
        <>
          <div className="metrics-grid">
            <MetricCard
              label="注册用户"
              value={data.users.total}
              hint={`正常 ${data.users.active} · 停用 ${data.users.disabled} · 7日新增 ${data.users.new_7d}`}
            />
            <MetricCard
              label="已发布平台模型"
              value={`${data.models.profiles_published} / ${data.models.profiles_total}`}
              hint={`供应商启用 ${data.models.connections_enabled} / ${data.models.connections_total}`}
            />
            <MetricCard
              label="近 7 日调用"
              value={data.usage_7d.calls.toLocaleString()}
              hint={`成功率 ${data.usage_7d.success_rate ?? "-"}% · 活跃会话 ${data.users.active_sessions}`}
            />
            <MetricCard
              label="近 7 日估算费用"
              value={data.usage_7d.cost_usd !== null ? `$${data.usage_7d.cost_usd.toFixed(4)}` : "-"}
              hint={`总 Token ${(data.usage_7d.input_tokens + data.usage_7d.output_tokens).toLocaleString()}`}
            />
          </div>

          <div className="grid-2">
            <section className="panel">
              <div className="panel-header">
                <h2>默认模型健康（近 24 小时）</h2>
                <span className="spacer" />
                <button type="button" className="small" onClick={() => onNavigate("models")}>管理模型</button>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr><th>用途</th><th>当前默认模型</th><th>调用</th><th>成功率</th><th>平均延迟</th></tr>
                  </thead>
                  <tbody>
                    {data.models.purpose_defaults.map((item) => (
                      <tr key={item.purpose}>
                        <td>{PURPOSE_LABELS[item.purpose] ?? item.purpose}</td>
                        <td>{item.model_name ? `${item.model_name} · ${item.connection_name ?? ""}` : <span className="muted">未设置</span>}</td>
                        <td>{item.health ? item.health.calls : "-"}</td>
                        <td>
                          {item.health && item.health.success_rate !== null ? (
                            <StatusBadge tone={item.health.success_rate >= 95 ? "success" : item.health.success_rate >= 80 ? "warning" : "danger"}>
                              {item.health.success_rate}%
                            </StatusBadge>
                          ) : "-"}
                        </td>
                        <td>{item.health?.avg_latency_ms !== null && item.health?.avg_latency_ms !== undefined ? `${item.health.avg_latency_ms} ms` : "-"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="panel">
              <div className="panel-header">
                <h2>服务与数据库状态</h2>
                <span className="spacer" />
                <button type="button" className="small" onClick={() => onNavigate("system")}>查看审计与详情</button>
              </div>
              <dl>
                <dt>应用版本</dt><dd>{data.service.version}</dd>
                <dt>运行实例</dt><dd>{data.service.instance_id}</dd>
                <dt>数据库</dt>
                <dd>
                  <StatusBadge tone={data.service.database.status === "ready" ? "success" : "warning"}>
                    {data.service.database.status}
                  </StatusBadge>
                  {data.service.database.schema_version ? ` · Schema v${data.service.database.schema_version}` : ""}
                </dd>
                <dt>管理员</dt><dd>{data.users.admins} 位活跃管理员</dd>
              </dl>
            </section>
          </div>
        </>
      )}
    </>
  );
}
