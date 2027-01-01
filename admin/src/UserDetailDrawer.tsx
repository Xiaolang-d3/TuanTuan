import { useEffect, useState } from "react";
import { AdminUserDetail, request } from "./api";
import { Banner, Drawer, EmptyState, LoadingBlock, StatusBadge, formatBytes, formatTime, formatUnix } from "./ui";

const METHOD_LABELS: Record<string, string> = { password: "密码", email_otp: "邮箱验证码", qq: "QQ" };

function QuotaRow({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  return (
    <div className="stack">
      <div className="row">
        <span>{label}</span>
        <span className="spacer" />
        <span className="muted num">{used.toLocaleString()} / {limit === null ? "不限" : limit.toLocaleString()}</span>
      </div>
      {limit !== null && <meter aria-label={`${label}占用`} min={0} max={limit} high={limit * 0.8} value={Math.min(used, limit)} />}
    </div>
  );
}

/** 用户详情抽屉：展示账号信息、活跃会话（可单独下线）、今日配额占用、近 30 天用量与存储。 */
export function UserDetailDrawer({ userId, onClose, onChanged }: { userId: number | null; onClose: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<AdminUserDetail>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  const load = (id: number) => request<AdminUserDetail>(`/admin/users/${id}`).then(setDetail, (reason: Error) => setError(reason.message));

  useEffect(() => {
    setDetail(undefined);
    setError("");
    if (userId !== null) void load(userId);
  }, [userId]);

  const revoke = async (sessionId: string) => {
    if (userId === null) return;
    setBusy(sessionId);
    setError("");
    try {
      await request(`/admin/users/${userId}/sessions/${sessionId}`, { method: "DELETE" });
      await load(userId);
      onChanged();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy("");
    }
  };

  return (
    <Drawer open={userId !== null} title={detail?.email ?? "用户详情"} onClose={onClose}>
      <Banner tone="error" message={error} onClose={() => setError("")} />
      {!detail ? (!error && <LoadingBlock />) : (
        <>
          <dl>
            <dt>昵称</dt><dd>{detail.display_name || "-"}</dd>
            <dt>角色</dt><dd>{detail.role === "admin" ? "管理员" : "普通用户"}</dd>
            <dt>状态</dt>
            <dd className="row">
              <StatusBadge tone={detail.status === "active" ? "success" : "danger"}>{detail.status === "active" ? "正常" : "已停用"}</StatusBadge>
              {detail.locked && <StatusBadge tone="warning">登录锁定</StatusBadge>}
            </dd>
            <dt>登录方式</dt><dd>{detail.login_methods.map((item) => METHOD_LABELS[item] ?? item).join("、") || "-"}</dd>
            <dt>注册时间</dt><dd>{formatTime(detail.created_at)}</dd>
            <dt>最近活跃</dt><dd>{formatUnix(detail.last_active_at)}</dd>
            <dt>存储占用</dt><dd>{detail.storage ? formatBytes(detail.storage.total_bytes) : "-"}</dd>
          </dl>

          <section className="stack-column">
            <h3>今日平台模型配额</h3>
            <QuotaRow label="调用次数" used={detail.usage.today.calls} limit={detail.usage.today.call_limit} />
            <QuotaRow label="Token" used={detail.usage.today.tokens} limit={detail.usage.today.token_limit} />
            <QuotaRow label="生图张数" used={detail.usage.today.images} limit={detail.usage.today.image_limit} />
            <QuotaRow label="视频个数" used={detail.usage.today.videos} limit={detail.usage.today.video_limit} />
          </section>

          <section className="stack-column">
            <h3>活跃会话 <small className="muted">{detail.sessions.length} 个</small></h3>
            {!detail.sessions.length ? <EmptyState title="没有活跃会话" /> : (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>设备</th><th>最近使用</th><th>到期</th><th>操作</th></tr></thead>
                  <tbody>
                    {detail.sessions.map((item) => (
                      <tr key={item.id}>
                        <td>
                          <div>{item.user_agent || "未知设备"}</div>
                          <div className="muted">{item.ip_hint || "-"}{item.persistent ? " · 保持登录" : ""}</div>
                        </td>
                        <td>{formatUnix(item.last_used_at)}</td>
                        <td>{formatUnix(item.expires_at)}</td>
                        <td>
                          {item.current ? <span className="muted">当前会话</span> : (
                            <button type="button" className="small danger" disabled={Boolean(busy)} onClick={() => void revoke(item.id)}>
                              {busy === item.id ? "下线中…" : "下线"}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="stack-column">
            <div className="row">
              <h3>平台模型用量 <small className="muted">{detail.usage.start_date} ~ {detail.usage.end_date}</small></h3>
              <span className="spacer" />
              <button
                type="button"
                className="small"
                onClick={() => {
                  window.location.hash = `#/usage?q=${encodeURIComponent(detail.email)}`;
                  onClose();
                }}
              >
                查看完整用量
              </button>
            </div>
            {!detail.usage.rows.length ? <EmptyState title="该时间段内没有平台模型调用" /> : (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>模型</th><th className="num">调用</th><th className="num">失败</th><th className="num">Token</th><th className="num">费用(USD)</th></tr></thead>
                  <tbody>
                    {detail.usage.rows.map((row) => (
                      <tr key={row.model_name}>
                        <td>{row.model_name}</td>
                        <td className="num">{row.calls.toLocaleString()}</td>
                        <td className="num">{row.errors.toLocaleString()}</td>
                        <td className="num">{(row.input_tokens + row.output_tokens).toLocaleString()}</td>
                        <td className="num">{row.cost_usd !== null ? row.cost_usd.toFixed(4) : "-"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </Drawer>
  );
}
