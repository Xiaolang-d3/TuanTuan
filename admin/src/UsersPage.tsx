import { useEffect, useState } from "react";
import { AdminUser, AdminUserPage, request } from "./api";
import { ConfirmDialog, EmptyState, Icon, LoadingBlock, StatusBadge, Toast, formatTime, formatUnix } from "./ui";
import { UserDetailDrawer } from "./UserDetailDrawer";

const METHOD_LABELS: Record<string, string> = { password: "密码", email_otp: "邮箱验证码", qq: "QQ" };
const BATCH_LABELS = { disable: "停用", enable: "启用", revoke: "踢下线" } as const;

type Filters = { q: string; role: "" | "admin" | "user"; status: "" | "active" | "disabled"; locked: boolean; sort: "created" | "last_active" };
const EMPTY_FILTERS: Filters = { q: "", role: "", status: "", locked: false, sort: "created" };

type PendingAction =
  | { kind: "role"; user: AdminUser; role: "admin" | "user" }
  | { kind: "status"; user: AdminUser; status: "active" | "disabled" }
  | { kind: "revoke"; user: AdminUser }
  | { kind: "reset_password"; user: AdminUser }
  | { kind: "batch"; action: keyof typeof BATCH_LABELS; users: AdminUser[] };

export function UsersPage() {
  const [data, setData] = useState<AdminUserPage>();
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<PendingAction>();
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [detailId, setDetailId] = useState<number | null>(null);
  const [resetResult, setResetResult] = useState<{ email: string; token: string; expiresAt: number } | null>(null);

  const load = (nextPage = page, next = filters) => {
    setLoading(true);
    const params = new URLSearchParams({ page: String(nextPage), page_size: "20", sort: next.sort });
    if (next.q) params.set("q", next.q);
    if (next.role) params.set("role", next.role);
    if (next.status) params.set("status", next.status);
    if (next.locked) params.set("locked", "true");
    return request<AdminUserPage>(`/admin/users?${params.toString()}`)
      .then((result) => { setData(result); setPicked(new Set()); }, (reason: Error) => setError(reason.message))
      .finally(() => setLoading(false));
  };

  const applyFilters = (patch: Partial<Filters>) => {
    const next = { ...filters, ...patch };
    setFilters(next);
    setPage(1);
    void load(1, next);
  };

  useEffect(() => { void load(1, EMPTY_FILTERS); }, []);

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
    if (pending.kind === "batch") {
      return void runAction(async () => {
        // 逐个调用现有单用户接口，单项失败（如最后一名管理员）不影响其余项，并汇总失败原因。
        const failures: string[] = [];
        for (const user of pending.users) {
          try {
            if (pending.action === "revoke") await request(`/admin/users/${user.id}/revoke-sessions`, { method: "POST" });
            else await request(`/admin/users/${user.id}/status`, { method: "PATCH", body: JSON.stringify({ status: pending.action === "disable" ? "disabled" : "active" }) });
          } catch (reason) {
            failures.push(`${user.email}：${(reason as Error).message}`);
          }
        }
        const done = pending.users.length - failures.length;
        setNotice(`已批量${BATCH_LABELS[pending.action]} ${done} 位用户`);
        if (failures.length) setError(`${failures.length} 位未处理：${failures.join("；")}`);
        await load();
      });
    }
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

  const hasFilters = Boolean(filters.q || filters.role || filters.status || filters.locked);
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;
  const pickedUsers = (data?.items ?? []).filter((user) => picked.has(user.id));

  return (
    <section className="panel">
      <Toast tone={error ? "error" : "success"} message={error || notice} onClose={() => { setError(""); setNotice(""); }} />
      <div className="panel-header">
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            applyFilters({ q: query.trim() });
          }}
        >
          <span className="search-box">
            <Icon name="search" />
            <input aria-label="搜索用户" placeholder="搜索邮箱或昵称" value={query} onChange={(event) => setQuery(event.target.value)} />
          </span>
          <button type="submit">搜索</button>
        </form>
        <select aria-label="筛选角色" value={filters.role} onChange={(event) => applyFilters({ role: event.target.value as Filters["role"] })}>
          <option value="">全部角色</option>
          <option value="admin">管理员</option>
          <option value="user">普通用户</option>
        </select>
        <select aria-label="筛选状态" value={filters.status} onChange={(event) => applyFilters({ status: event.target.value as Filters["status"] })}>
          <option value="">全部状态</option>
          <option value="active">正常</option>
          <option value="disabled">已停用</option>
        </select>
        <label className="inline">
          <input type="checkbox" checked={filters.locked} onChange={(event) => applyFilters({ locked: event.target.checked })} />
          仅登录锁定
        </label>
        <select aria-label="排序方式" value={filters.sort} onChange={(event) => applyFilters({ sort: event.target.value as Filters["sort"] })}>
          <option value="created">按注册时间</option>
          <option value="last_active">按最近活跃</option>
        </select>
        {hasFilters && (
          <button
            type="button"
            className="small ghost"
            onClick={() => {
              setQuery("");
              applyFilters({ ...EMPTY_FILTERS, sort: filters.sort });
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

      {pickedUsers.length > 0 && (
        <div className="row inline-add-bar">
          <span>已选中 {pickedUsers.length} 位用户</span>
          {(["disable", "enable", "revoke"] as const).map((action) => (
            <button key={action} type="button" className={action === "disable" ? "small danger" : "small"} disabled={busy} onClick={() => setPending({ kind: "batch", action, users: pickedUsers })}>
              批量{BATCH_LABELS[action]}
            </button>
          ))}
          <button type="button" className="small ghost" onClick={() => setPicked(new Set())}>取消选择</button>
        </div>
      )}

      {loading && !data ? <LoadingBlock /> : !data?.items.length ? (
        <EmptyState title="没有匹配的用户" description="可尝试清空搜索关键词或更换筛选条件。" />
      ) : (
        <>
          <div className="table-wrap">
            <table className="card-table">
              <thead>
                <tr>
                  <th className="cell-select">
                    <input
                      type="checkbox"
                      aria-label="全选当前页用户"
                      checked={data.items.every((user) => picked.has(user.id))}
                      onChange={(event) => setPicked(event.target.checked ? new Set(data.items.map((user) => user.id)) : new Set())}
                    />
                  </th>
                  <th>邮箱 / 昵称</th><th>角色</th><th>登录方式</th><th>状态</th><th className="num">活跃会话</th><th>最近活跃</th><th>注册时间</th><th>操作</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((user) => (
                  <tr key={user.id}>
                    <td className="cell-select">
                      <input
                        type="checkbox"
                        aria-label={`选择 ${user.email}`}
                        checked={picked.has(user.id)}
                        onChange={(event) => {
                          const next = new Set(picked);
                          if (event.target.checked) next.add(user.id); else next.delete(user.id);
                          setPicked(next);
                        }}
                      />
                    </td>
                    <td className="cell-main">
                      <div><button type="button" className="link-btn" onClick={() => setDetailId(user.id)}>{user.email}</button></div>
                      {user.display_name && <div className="muted">{user.display_name}</div>}
                    </td>
                    <td data-label="角色">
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
                    <td data-label="登录方式">
                      <div className="row">
                        {user.login_methods.map((method) => (
                          <StatusBadge key={method}>{METHOD_LABELS[method] ?? method}</StatusBadge>
                        ))}
                      </div>
                    </td>
                    <td data-label="状态">
                      <div className="row">
                        <StatusBadge tone={user.status === "active" ? "success" : "danger"}>
                          {user.status === "active" ? "正常" : "已停用"}
                        </StatusBadge>
                        {user.locked && <StatusBadge tone="warning">登录锁定</StatusBadge>}
                      </div>
                    </td>
                    <td className="num" data-label="活跃会话">{user.active_sessions}</td>
                    <td data-label="最近活跃">{formatUnix(user.last_active_at)}</td>
                    <td data-label="注册时间">{formatTime(user.created_at)}</td>
                    <td data-label="操作" className="cell-actions">
                      <div className="row">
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
        danger={pending?.kind === "status" && pending.status === "disabled" || pending?.kind === "revoke" || pending?.kind === "batch" && pending.action !== "enable"}
        title={
          pending?.kind === "batch" ? `确认批量${BATCH_LABELS[pending.action]}`
            : pending?.kind === "role" ? "确认变更用户角色"
            : pending?.kind === "revoke" ? "确认强制下线"
            : pending?.kind === "reset_password" ? "确认生成密码重置口令"
            : pending?.status === "disabled" ? "确认停用账号" : "确认启用账号"
        }
        description={
          pending?.kind === "batch"
            ? `将对 ${pending.users.length} 位用户执行“${BATCH_LABELS[pending.action]}”：${pending.users.map((user) => user.email).join("、")}。${pending.action === "disable" ? "停用会同时踢出其全部在线会话。" : ""}`
            : pending?.kind === "role"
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
      <UserDetailDrawer userId={detailId} onClose={() => setDetailId(null)} onChanged={() => void load()} />
    </section>
  );
}
