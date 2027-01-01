import { FormEvent, useEffect, useState } from "react";
import { AdminInviteCode, AlertEvent, PlatformPolicy, request } from "./api";
import { Banner, EmptyState, Icon, LoadingBlock, StatusBadge, Toast, formatTime } from "./ui";

const optInt = (value: string) => (value.trim() ? Number(value.trim()) : null);
const optFloat = (value: string) => (value.trim() ? Number(value.trim()) : null);

export function SettingsPage() {
  const [policy, setPolicy] = useState<PlatformPolicy>();
  const [savedSnapshot, setSavedSnapshot] = useState<PlatformPolicy>();
  const [webhookUrl, setWebhookUrl] = useState("");
  const [clearWebhook, setClearWebhook] = useState(false);
  const [qqSecret, setQqSecret] = useState("");
  const [clearSecret, setClearSecret] = useState(false);
  const [history, setHistory] = useState<AlertEvent[]>([]);
  const [invites, setInvites] = useState<AdminInviteCode[]>([]);
  const [inviteNote, setInviteNote] = useState("");
  const [inviteMaxUses, setInviteMaxUses] = useState("1");
  const [inviteHours, setInviteHours] = useState("72");
  const [createdInvite, setCreatedInvite] = useState<AdminInviteCode | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [testingAlert, setTestingAlert] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const [pol, alerts, inviteRes] = await Promise.all([
        request<PlatformPolicy>("/admin/policy"),
        request<AlertEvent[]>("/admin/alerts/history?limit=20"),
        request<{ items?: AdminInviteCode[] }>("/admin/invite-codes"),
      ]);
      setPolicy(pol);
      setSavedSnapshot(pol);
      setHistory(Array.isArray(alerts) ? alerts : []);
      setInvites(Array.isArray(inviteRes?.items) ? inviteRes.items : []);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const dirty = Boolean(
    policy && savedSnapshot && (
      JSON.stringify(policy) !== JSON.stringify(savedSnapshot)
      || webhookUrl.trim() !== ""
      || clearWebhook
      || qqSecret.trim() !== ""
      || clearSecret
    ),
  );

  const savePolicy = async (): Promise<boolean> => {
    if (!policy) return false;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const payload = {
        registration_open: policy.registration_open,
        registration_invite_only: policy.registration_invite_only,
        allow_platform_models_for_users: policy.allow_platform_models_for_users,
        global_daily_call_limit: policy.global_daily_call_limit,
        global_daily_token_limit: policy.global_daily_token_limit,
        global_daily_cost_limit_usd: policy.global_daily_cost_limit_usd,
        user_daily_call_limit: policy.user_daily_call_limit,
        user_daily_token_limit: policy.user_daily_token_limit,
        global_daily_image_limit: policy.global_daily_image_limit,
        global_daily_video_limit: policy.global_daily_video_limit,
        user_daily_image_limit: policy.user_daily_image_limit,
        user_daily_video_limit: policy.user_daily_video_limit,
        announcement_enabled: policy.announcement_enabled,
        announcement_title: policy.announcement_title,
        announcement_body: policy.announcement_body,
        announcement_level: policy.announcement_level,
        alert_enabled: policy.alert_enabled,
        alert_error_rate_threshold: policy.alert_error_rate_threshold,
        alert_min_calls: policy.alert_min_calls,
        alert_window_minutes: policy.alert_window_minutes,
        alert_cooldown_minutes: policy.alert_cooldown_minutes,
        alert_channel: policy.alert_channel,
        alert_qq_app_id: policy.alert_qq_app_id,
        alert_qq_group_openid: policy.alert_qq_group_openid,
        ...(webhookUrl.trim() ? { alert_webhook_url: webhookUrl.trim() } : {}),
        ...(clearWebhook ? { clear_alert_webhook_url: true } : {}),
        ...(qqSecret.trim() ? { alert_qq_app_secret: qqSecret.trim() } : {}),
        ...(clearSecret ? { clear_alert_qq_app_secret: true } : {}),
      };
      const saved = await request<PlatformPolicy>("/admin/policy", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setPolicy(saved);
      setSavedSnapshot(saved);
      setWebhookUrl("");
      setClearWebhook(false);
      setQqSecret("");
      setClearSecret(false);
      setNotice("平台策略已保存并立即生效");
      return true;
    } catch (reason) {
      setError((reason as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void savePolicy();
  };

  const handleReset = () => {
    if (!savedSnapshot) return;
    setPolicy(savedSnapshot);
    setWebhookUrl("");
    setClearWebhook(false);
    setQqSecret("");
    setClearSecret(false);
    setError("");
  };

  const handleTestAlert = async () => {
    setTestingAlert(true);
    setError("");
    setNotice("");
    try {
      if (dirty) {
        const ok = await savePolicy();
        if (!ok) return;
      }
      const item = await request<AlertEvent>("/admin/alerts/test", { method: "POST" });
      setHistory((prev) => [item, ...prev.slice(0, 19)]);
      if (item.status === "sent") setNotice("测试告警发送成功");
      else setError(`测试告警发送失败：${item.message}`);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setTestingAlert(false);
    }
  };

  const handleCreateInvite = async () => {
    setInviteBusy(true);
    setError("");
    setNotice("");
    try {
      const maxUses = Math.max(1, Number(inviteMaxUses) || 1);
      const hours = optInt(inviteHours);
      const item = await request<AdminInviteCode>("/admin/invite-codes", {
        method: "POST",
        body: JSON.stringify({
          note: inviteNote.trim(),
          max_uses: maxUses,
          expires_in_hours: hours,
        }),
      });
      setCreatedInvite(item);
      setInvites((prev) => [item, ...prev]);
      setInviteNote("");
      setNotice(`已创建邀请码 ${item.code_preview}`);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setInviteBusy(false);
    }
  };

  const handleRevokeInvite = async (codeHash: string) => {
    setInviteBusy(true);
    setError("");
    try {
      await request(`/admin/invite-codes/${encodeURIComponent(codeHash)}/revoke`, { method: "POST" });
      setInvites((prev) => prev.map((item) => (item.code_hash === codeHash ? { ...item, revoked_at: Math.floor(Date.now() / 1000) } : item)));
      setNotice("邀请码已作废");
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setInviteBusy(false);
    }
  };

  if (loading && !policy) return <LoadingBlock text="正在加载平台策略…" />;
  if (!policy) return <Banner tone="error" message={error} />;

  return (
    <div className="stack-column">
      <Toast tone={error ? "error" : "success"} message={error || notice} onClose={() => { setError(""); setNotice(""); }} />

      <form className="stack-column" onSubmit={handleSubmit}>
        <section className="panel">
          <div className="panel-header"><h2>访问与配额防刷</h2></div>
          <div className="stack">
            <label className="inline">
              <input
                type="checkbox"
                checked={policy.registration_open}
                onChange={(event) => setPolicy({ ...policy, registration_open: event.target.checked })}
              />
              开放新用户注册（关闭后仅现有用户与管理员可登录）
            </label>
            <label className="inline">
              <input
                type="checkbox"
                checked={policy.registration_invite_only}
                disabled={!policy.registration_open}
                onChange={(event) => setPolicy({ ...policy, registration_invite_only: event.target.checked })}
              />
              仅限邀请码注册（需凭管理员生成的邀请码才能注册新账号）
            </label>
            <label className="inline">
              <input
                type="checkbox"
                checked={policy.allow_platform_models_for_users}
                onChange={(event) => setPolicy({ ...policy, allow_platform_models_for_users: event.target.checked })}
              />
              允许普通用户使用平台共享模型
            </label>
          </div>
          <div className="form-grid-2">
            <label>全站每日调用上限
              <input
                type="number"
                min={1}
                placeholder="不限"
                value={policy.global_daily_call_limit ?? ""}
                onChange={(event) => setPolicy({ ...policy, global_daily_call_limit: optInt(event.target.value) })}
              />
            </label>
            <label>全站每日 Token 上限
              <input
                type="number"
                min={1}
                placeholder="不限"
                value={policy.global_daily_token_limit ?? ""}
                onChange={(event) => setPolicy({ ...policy, global_daily_token_limit: optInt(event.target.value) })}
              />
            </label>
            <label>全站每日费用上限 (USD)
              <input
                type="number"
                min={0.01}
                step="any"
                placeholder="不限"
                value={policy.global_daily_cost_limit_usd ?? ""}
                onChange={(event) => setPolicy({ ...policy, global_daily_cost_limit_usd: optFloat(event.target.value) })}
              />
            </label>
            <label>单用户每日调用上限
              <input
                type="number"
                min={1}
                placeholder="不限"
                value={policy.user_daily_call_limit ?? ""}
                onChange={(event) => setPolicy({ ...policy, user_daily_call_limit: optInt(event.target.value) })}
              />
            </label>
            <label>单用户每日 Token 上限
              <input
                type="number"
                min={1}
                placeholder="不限"
                value={policy.user_daily_token_limit ?? ""}
                onChange={(event) => setPolicy({ ...policy, user_daily_token_limit: optInt(event.target.value) })}
              />
            </label>
            {([
              ["global_daily_image_limit", "全站每日生图上限（张）"],
              ["global_daily_video_limit", "全站每日视频上限（个）"],
              ["user_daily_image_limit", "单用户每日生图上限（张）"],
              ["user_daily_video_limit", "单用户每日视频上限（个）"],
            ] as const).map(([key, label]) => (
              <label key={key}>{label}
                <input
                  type="number"
                  min={1}
                  placeholder="不限"
                  value={policy[key] ?? ""}
                  onChange={(event) => setPolicy({ ...policy, [key]: optInt(event.target.value) })}
                />
              </label>
            ))}
          </div>
        </section>

        <section className="panel">
          <div className="panel-header"><h2>全站公告条</h2></div>
          <div className="stack">
            <label className="inline">
              <input
                type="checkbox"
                checked={policy.announcement_enabled}
                onChange={(event) => setPolicy({ ...policy, announcement_enabled: event.target.checked })}
              />
              在前台工作区顶部展示全站公告
            </label>
            <label>公告级别
              <select
                value={policy.announcement_level}
                onChange={(event) => setPolicy({ ...policy, announcement_level: event.target.value as PlatformPolicy["announcement_level"] })}
              >
                <option value="info">通知（蓝色）</option>
                <option value="warning">维护提醒（黄色）</option>
                <option value="danger">紧急通知（红色）</option>
              </select>
            </label>
            <label>公告标题
              <input
                maxLength={120}
                placeholder="例如：系统升级通知"
                value={policy.announcement_title}
                onChange={(event) => setPolicy({ ...policy, announcement_title: event.target.value })}
              />
            </label>
            <label>公告内容
              <textarea
                rows={3}
                maxLength={1000}
                placeholder="填写面向全站用户的维护说明或新功能提示"
                value={policy.announcement_body}
                onChange={(event) => setPolicy({ ...policy, announcement_body: event.target.value })}
              />
            </label>
          </div>
          {(policy.announcement_title || policy.announcement_body) && (
            <div className={`announcement-preview tone-${policy.announcement_level}`}>
              {policy.announcement_title && <strong>{policy.announcement_title}</strong>}
              {policy.announcement_body && <span>{policy.announcement_body}</span>}
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <h2>异常错误率告警</h2>
            <span className="spacer" />
            <button type="button" className="small" disabled={testingAlert || busy} onClick={() => void handleTestAlert()}>
              {testingAlert ? "发送中…" : dirty ? "保存并发送测试告警" : "发送测试告警"}
            </button>
          </div>
          <label className="inline">
            <input
              type="checkbox"
              checked={policy.alert_enabled}
              onChange={(event) => setPolicy({ ...policy, alert_enabled: event.target.checked })}
            />
            启用平台模型错误率自动告警
          </label>
          <div className="form-grid-2">
            <label>错误率阈值 (%)
              <input
                type="number"
                min={1}
                max={100}
                step="any"
                value={policy.alert_error_rate_threshold}
                onChange={(event) => setPolicy({ ...policy, alert_error_rate_threshold: Number(event.target.value || 20) })}
              />
            </label>
            <label>最小采样次数
              <input
                type="number"
                min={1}
                max={10000}
                value={policy.alert_min_calls}
                onChange={(event) => setPolicy({ ...policy, alert_min_calls: Number(event.target.value || 10) })}
              />
            </label>
            <label>统计窗口 (分钟)
              <input
                type="number"
                min={1}
                max={1440}
                value={policy.alert_window_minutes}
                onChange={(event) => setPolicy({ ...policy, alert_window_minutes: Number(event.target.value || 15) })}
              />
            </label>
            <label>告警冷却 (分钟)
              <input
                type="number"
                min={1}
                max={1440}
                value={policy.alert_cooldown_minutes}
                onChange={(event) => setPolicy({ ...policy, alert_cooldown_minutes: Number(event.target.value || 30) })}
              />
            </label>
          </div>
          <div className="stack">
            <label>告警通道
              <select
                value={policy.alert_channel}
                onChange={(event) => setPolicy({ ...policy, alert_channel: event.target.value as "webhook" | "qq_group" })}
              >
                <option value="webhook">Webhook (JSON POST)</option>
                <option value="qq_group">QQ 群机器人</option>
              </select>
            </label>
            {policy.alert_channel === "webhook" ? (
              <label>Webhook 地址
                <div className="row">
                  <input
                    className="spacer"
                    placeholder={
                      clearWebhook
                        ? "保存后将清除现有地址"
                        : policy.alert_webhook_configured
                        ? `已配置（${policy.alert_webhook_url_preview}），留空保持不变`
                        : "https://example.com/webhook"
                    }
                    value={webhookUrl}
                    onChange={(event) => { setWebhookUrl(event.target.value); setClearWebhook(false); }}
                  />
                  {policy.alert_webhook_configured && (
                    <button type="button" className="small" onClick={() => { setWebhookUrl(""); setClearWebhook(!clearWebhook); }}>
                      {clearWebhook ? "撤销清除" : "清除地址"}
                    </button>
                  )}
                </div>
              </label>
            ) : (
              <>
                <label>QQ 机器人 App ID
                  <input
                    value={policy.alert_qq_app_id}
                    onChange={(event) => setPolicy({ ...policy, alert_qq_app_id: event.target.value })}
                  />
                </label>
                <label>QQ 群 OpenID
                  <input
                    value={policy.alert_qq_group_openid}
                    onChange={(event) => setPolicy({ ...policy, alert_qq_group_openid: event.target.value })}
                  />
                </label>
                <label>QQ 机器人 App Secret
                  <div className="row">
                    <input
                      className="spacer"
                      type="password"
                      autoComplete="new-password"
                      placeholder={clearSecret ? "保存后将清除现有密钥" : policy.alert_qq_secret_configured ? "已加密保存；留空表示保持不变" : "填写 App Secret"}
                      value={qqSecret}
                      onChange={(event) => { setQqSecret(event.target.value); setClearSecret(false); }}
                    />
                    {policy.alert_qq_secret_configured && (
                      <button type="button" className="small" onClick={() => { setQqSecret(""); setClearSecret(!clearSecret); }}>
                        {clearSecret ? "撤销清除" : "清除密钥"}
                      </button>
                    )}
                  </div>
                </label>
              </>
            )}
          </div>
          <div className="row">
            <button type="submit" className="primary-inline" disabled={busy}>{busy ? "保存中…" : "保存策略"}</button>
          </div>
        </section>

        {dirty && (
          <div className="sticky-save-bar">
            <span>有未保存的策略更改</span>
            <span className="spacer" />
            <button type="button" className="small" disabled={busy} onClick={handleReset}>还原</button>
            <button type="button" className="small primary-inline" disabled={busy} onClick={() => void savePolicy()}>
              {busy ? "保存中…" : "立即保存"}
            </button>
          </div>
        )}
      </form>

      <section className="panel">
        <div className="panel-header">
          <h2>注册邀请码</h2>
        </div>
        <div className="row">
          <input
            aria-label="邀请码备注"
            placeholder="备注（如：内测群）"
            value={inviteNote}
            onChange={(event) => setInviteNote(event.target.value)}
          />
          <input
            aria-label="可用次数"
            type="number"
            min={1}
            max={1000}
            style={{ width: 96 }}
            value={inviteMaxUses}
            onChange={(event) => setInviteMaxUses(event.target.value)}
          />
          <input
            aria-label="有效期小时"
            type="number"
            min={1}
            placeholder="有效小时(空=永久)"
            style={{ width: 140 }}
            value={inviteHours}
            onChange={(event) => setInviteHours(event.target.value)}
          />
          <button type="button" className="primary-inline" disabled={inviteBusy} onClick={() => void handleCreateInvite()}>
            {inviteBusy ? "生成中…" : "生成邀请码"}
          </button>
        </div>
        {createdInvite?.code ? (
          <div className="banner" role="status">
            <span>新邀请码（仅展示一次）：<code>{createdInvite.code}</code></span>
            <button
              type="button"
              className="small"
              onClick={() => {
                if (createdInvite.code) void navigator.clipboard?.writeText(createdInvite.code);
                setNotice("已复制邀请码");
              }}
            >
              复制
            </button>
          </div>
        ) : null}
        {!invites.length ? <EmptyState title="暂无邀请码" /> : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>前缀</th><th>备注</th><th className="num">已用 / 上限</th><th>状态</th><th>操作</th></tr>
              </thead>
              <tbody>
                {invites.map((item) => {
                  const expired = Boolean(item.expires_at && item.expires_at * 1000 <= Date.now());
                  const exhausted = item.used_count >= item.max_uses;
                  const active = !item.revoked_at && !expired && !exhausted;
                  return (
                    <tr key={item.code_hash}>
                      <td><code>{item.code_preview}</code></td>
                      <td>{item.note || "—"}</td>
                      <td className="num">{item.used_count} / {item.max_uses}</td>
                      <td>
                        <StatusBadge tone={active ? "success" : "danger"}>
                          {item.revoked_at ? "已作废" : expired ? "已过期" : exhausted ? "已用完" : "可用"}
                        </StatusBadge>
                      </td>
                      <td>
                        {!item.revoked_at ? (
                          <button type="button" className="small danger" disabled={inviteBusy} onClick={() => void handleRevokeInvite(item.code_hash)}>
                            作废
                          </button>
                        ) : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2>最近告警记录</h2>
          <span className="spacer" />
          <button type="button" className="small" onClick={() => void load()}><Icon name="refresh" /> 刷新</button>
        </div>
        {!history.length ? <EmptyState title="暂无告警记录" /> : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>时间</th><th>通道</th><th>状态</th><th className="num">错误率 / 样本</th><th>内容</th></tr>
              </thead>
              <tbody>
                {history.map((item) => (
                  <tr key={item.id}>
                    <td>{formatTime(item.created_at)}</td>
                    <td>{item.channel}</td>
                    <td><StatusBadge tone={item.status === "sent" ? "success" : "danger"}>{item.status}</StatusBadge></td>
                    <td className="num">{item.calls ? `${item.error_rate}% (${item.errors}/${item.calls})` : "测试"}</td>
                    <td>{item.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
