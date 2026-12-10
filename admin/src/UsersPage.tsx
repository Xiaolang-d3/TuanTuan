import { useEffect, useState } from "react";
import { AdminUser, AdminUserPage, request } from "./api";
import { Banner, ConfirmDialog, EmptyState, Icon, LoadingBlock, StatusBadge, Toast, formatTime } from "./ui";

const METHOD_LABELS: Record<string, string> = { password: "密码", email_otp: "邮箱验证码", qq: "QQ" };

type PendingAction =
  | { kind: "role"; user: AdminUser; role: "admin" | "user" }
  | { kind: "status"; user: AdminUser; status: "active" | "disabled" }
  | { kind: "revoke"; user: AdminUser }
  | { kind: "reset_password"; user: AdminUser };

export function UsersPage() {
  const [data, setData] = useState<AdminUserPage>();
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<"" | "admin" | "user">("");
  const [statusFilter, setStatusFilter] = useState<"" | "active" | "disabled">("");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<PendingAction>();
  const [resetResult, setResetResult] = useState<{ email: string; token: string; expiresAt: number } | null>(null);

  const load = (nextPage = page, q = appliedQuery, role = roleFilter, status = statusFilter) => {
    setLoading(true);
    const params = new URLSearchParams({ page: String(nextPage), page_size: "20" });
    if (q) params.set("q", q);
    if (role) params.set("role", role);
    if (status) params.set("status", status);
    return request<AdminUserPage>(`/admin/users?${params.toString()}`)
      .then(setData, (reason: Error) => setError(reason.message))
      .finally(() => setLoading(false));
  };

  useEffect(() => { void load(1, "", "", ""); }, []);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
      setPending(undefined);
    }
  };

  const confirmAction = () => {
    if (!pending) return;
    if (pending.kind === "role") {
      return void runAction(async () => {
        await request(`/admin/users/${pending.user.id}/role`, { method: "PATCH", body: JSON.stringify({ role: pending.role }) });
        setNotice(`已更新 ${pending.user.email} 的角色`);
        await load();
      });
    }
    if (pending.kind === "status") {
      return void runAction(async () => {
        const res = await request<{ revoked_sessions: number }>(`/admin/users/${pending.user.id}/status`, {
          method: "PATCH",
          body: JSON.stringify({ status: pending.status }),
        });
        setNotice(pending.status === "disabled" ? `已停用 ${pending.user.email}（同时撤销 ${res.revoked_sessions} 个会话）` : `已恢复 ${pending.user.email}`);
        await load();
      });
    }
    if (pending.kind === "reset_password") {
      return void runAction(async () => {
        const res = await request<{ id: number; token: string; expires_at: number }>(`/admin/users/${pending.user.id}/password-reset-token`, {
          method: "POST",
        });
        setResetResult({ email: pending.user.email, token: res.token, expiresAt: res.expires_at });
        setNotice(`已为 ${pending.user.email} 生成一次性密码重置口令`);
      });
    }
    return void runAction(async () => {
      const res = await request<{ revoked: number }>(`/admin/users/${pending.user.id}/revoke-sessions`, { method: "POST" });
      setNotice(`已撤销 ${pending.user.email} 的 ${res.revoked} 个活跃会话`);
      await load();
    });
  };

  const hasFilters = Boolean(appliedQuery || roleFilter || statusFilter);
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;

  return (
    <section className="panel">
      <Toast tone={error ? "error" : "success"} message={error || notice} onClose={() => { setError(""); setNotice(""); }} />
      <div className="panel-header">
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = query.trim();
            setAppliedQuery(trimmed);
            setPage(1);
            void load(1, trimmed, roleFilter, statusFilter);
          }}
        >
          <span className="search-box">
            <Icon name="search" />
            <input aria-label="搜索用户" placeholder="搜索邮箱或昵称" value={query} onChange={(event) => setQuery(event.target.value)} />
          </span>
          <button type="submit">搜索</button>
        </form>
        <select
          aria-label="筛选角色"
          value={roleFilter}
          onChange={(event) => {
            const next = event.target.value as "" | "admin" | "user";
            setRoleFilter(next);
            setPage(1);
            void load(1, appliedQuery, next, statusFilter);
          }}
        >
          <option value="">全部角色</option>
          <option value="admin">管理员</option>
          <option value="user">普通用户</option>
        </select>
        <select
          aria-label="筛选状态"
          value={statusFilter}
          onChange={(event) => {
            const next = event.target.value as "" | "active" | "disabled";
            setStatusFilter(next);
            setPage(1);
            void load(1, appliedQuery, roleFilter, next);
          }}
        >
          <option value="">全部状态</option>
          <option value="active">正常</option>
          <option value="disabled">已停用</option>
        </select>
        {hasFilters && (
          <button
            type="button"
            className="small ghost"
            onClick={() => {
              setQuery("");
              setAppliedQuery("");
              setRoleFilter("");
              setStatusFilter("");
              setPage(1);
              void load(1, "", "", "");
            }}
          >
            重置筛选
          </button>
        )}
        <span className="spacer" />
        <button type="button" className="small" onClick={() => void load()}>
          <Icon name="refresh" /> 刷新
        </button>
      </div>

      <Banner tone="error" message={error} onClose={() => setError("")} />
      <Banner tone="success" message={notice} onClose={() => setNotice("")} />
      {resetResult ? (
        <div className="banner" role="region" aria-label="一次性重置口令">
          <div className="stack">
            <strong>{resetResult.email} 的一次性重置口令（有效期至 {new Date(resetResult.expiresAt * 1000).toLocaleString("zh-CN")}）</strong>
            <div className="row">
              <code>{resetResult.token}</code>
              <button
                type="button"
                className="small"
                onClick={() => {
                  void navigator.clipboard?.writeText(resetResult.token);
                  setNotice("已复制重置口令");
                }}
              >
                复制口令
              </button>
              <button
                type="button"
                className="small"
                onClick={() => {
                  const link = `${window.location.origin}/#/reset-password?token=${encodeURIComponent(resetResult.token)}`;
                  void navigator.clipboard?.writeText(link);
                  setNotice("已复制重置链接");
                }}
              >
                复制链接
              </button>
              <button type="button" className="small ghost" onClick={() => setResetResult(null)}>关闭</button>
            </div>
          </div>
        </div>
      ) : null}

      {loading && !data ? <LoadingBlock /> : !data?.items.length ? (
        <EmptyState title="没有匹配的用户" description="可尝试清空搜索关键词或更换筛选条件。" />
      ) : (
        <>
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>邮箱 / 昵称</th><th>角色</th><th>登录方式</th><th>状态</th><th className="num">活跃会话</th><th>注册时间</th><th>操作</th></tr>
              </thead>
              <tbody>
                {data.items.map((user) => (
                  <tr key={user.id}>
                    <td>
                      <div><strong>{user.email}</strong></div>
                      {user.display_name && <div className="muted">{user.display_name}</div>}
                    </td>
                    <td>
                      <select
                        aria-label={`角色 ${user.email}`}
                        value={user.role}
                        disabled={busy}
                        onChange={(event) => {
                          const role = event.target.value as "admin" | "user";
                          if (role !== user.role) setPending({ kind: "role", user, role });
                        }}
                      >
                        <option value="admin">管理员</option>
                        <option value="user">普通用户</option>
                      </select>
                    </td>
                    <td>
                      <div className="row">
                        {user.login_methods.map((method) => (
                          <StatusBadge key={method}>{METHOD_LABELS[method] ?? method}</StatusBadge>
                        ))}
                      </div>
                    </td>
                    <td>
                      <div className="row">
                        <StatusBadge tone={user.status === "active" ? "success" : "danger"}>
                          {user.status === "active" ? "正常" : "已停用"}
                        </StatusBadge>
                        {user.locked && <StatusBadge tone="warning">登录锁定</StatusBadge>}
                      </div>
                    </td>
                    <td className="num">{user.active_sessions}</td>
                    <td>{formatTime(user.created_at)}</td>
                    <td>
                      <div className="row">
                        <button
                          type="button"
                          className="small"
                          onClick={() => {
                            window.location.hash = `#/usage?q=${encodeURIComponent(user.email)}`;
                          }}
                        >
                          看用量
                        </button>
                        {user.status === "active" ? (
                          <button type="button" className="small danger" disabled={busy} onClick={() => setPending({ kind: "status", user, status: "disabled" })}>停用</button>
                        ) : (
                          <button type="button" className="small" disabled={busy} onClick={() => void runAction(async () => {
                            await request(`/admin/users/${user.id}/status`, { method: "PATCH", body: JSON.stringify({ status: "active" }) });
                            setNotice(`已恢复 ${user.email}`);
                            await load();
                          })}>启用</button>
                        )}
                        <button type="button" className="small" disabled={busy || user.active_sessions === 0} onClick={() => setPending({ kind: "revoke", user })}>踢下线</button>
                        {!user.email.endsWith("@qq.tuantuan.invalid") && (
                          <button type="button" className="small" disabled={busy} onClick={() => setPending({ kind: "reset_password", user })}>重置密码</button>
                        )}
                        {user.locked && (
                          <button type="button" className="small" disabled={busy} onClick={() => void runAction(async () => {
                            await request(`/admin/users/${user.id}/unlock`, { method: "POST" });
                            setNotice(`已解除 ${user.email} 的登录锁定`);
                            await load();
                          })}>解锁</button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="row">
            <span className="muted num">共 {data.total} 位用户 · 第 {data.page} / {totalPages} 页</span>
            <span className="spacer" />
            <button type="button" className="small" disabled={page <= 1 || loading} onClick={() => {
              const prev = page - 1;
              setPage(prev);
              void load(prev);
            }}>上一页</button>
            <button type="button" className="small" disabled={page >= totalPages || loading} onClick={() => {
              const next = page + 1;
              setPage(next);
              void load(next);
            }}>下一页</button>
          </div>
        </>
      )}

      <ConfirmDialog
        open={Boolean(pending)}
        busy={busy}
        danger={pending?.kind === "status" && pending.status === "disabled" || pending?.kind === "revoke"}
        title={
          pending?.kind === "role" ? "确认变更用户角色"
            : pending?.kind === "revoke" ? "确认强制下线"
            : pending?.kind === "reset_password" ? "确认生成密码重置口令"
            : pending?.status === "disabled" ? "确认停用账号" : "确认启用账号"
        }
        description={
          pending?.kind === "role"
            ? `确定将 ${pending.user.email} 的角色设为「${pending.role === "admin" ? "管理员" : "普通用户"}」？`
            : pending?.kind === "revoke"
            ? `确定撤销 ${pending.user.email} 的全部活跃会话（共 ${pending.user.active_sessions} 个）？该用户需重新登录。`
            : pending?.kind === "reset_password"
            ? `确定为 ${pending.user.email} 生成一次性密码重置口令？口令 30 分钟内有效，使用后旧会话将全部失效。`
            : pending ? `确定停用 ${pending.user.email}？停用后将立即踢出所有在线会话并禁止登录。` : ""
        }
        confirmText="确认执行"
        onCancel={() => setPending(undefined)}
        onConfirm={() => void confirmAction()}
      />
    </section>
  );
}
