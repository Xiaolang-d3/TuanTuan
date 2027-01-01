import { useEffect, useState } from "react";
import { AuditLogPage, CleanupResult, StorageStats, SystemInfo, downloadFile, request } from "./api";
import { ConfirmDialog, EmptyState, Icon, LoadingBlock, MetricCard, StatusBadge, Toast, formatBytes, formatTime } from "./ui";

const ACTION_OPTIONS = [
  ["", "全部操作"],
  ["connection.create", "添加供应商"],
  ["connection.update", "更新供应商"],
  ["connection.delete", "删除供应商"],
  ["profile.create", "添加模型"],
  ["profile.batch_create", "批量添加模型"],
  ["profile.update", "更新模型"],
  ["media_price.update", "更新媒体单价"],
  ["profile.delete", "删除模型"],
  ["profile.test", "测试模型"],
  ["purpose_default.set", "设置用途默认"],
  ["default_profile.set", "设置全局默认"],
  ["model.fallbacks.update", "更新备用路由"],
  ["platform.policy.update", "更新平台策略"],
  ["alert.test", "发送测试告警"],
  ["storage.cleanup", "执行存储清理"],
  ["user.role", "调整用户角色"],
  ["user.status", "修改账号状态"],
  ["user.revoke_sessions", "强制撤销会话"],
  ["user.revoke_session", "下线单个会话"],
  ["user.unlock", "解除登录锁定"],
  ["user.password_reset_token", "生成重置口令"],
  ["invite.create", "创建邀请码"],
  ["invite.revoke", "作废邀请码"],
] as const;

const PAGE_SIZE = 20;

export function SystemPage() {
  const [info, setInfo] = useState<SystemInfo>();
  const [storage, setStorage] = useState<StorageStats>();
  const [storageLoading, setStorageLoading] = useState(false);
  const [logs, setLogs] = useState<AuditLogPage>();
  const [actionFilter, setActionFilter] = useState("");
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [offset, setOffset] = useState(0);
  const [pruneDays, setPruneDays] = useState(30);
  const [pruneEvents, setPruneEvents] = useState(true);
  const [pruneSessions, setPruneSessions] = useState(true);
  const [vacuumDbs, setVacuumDbs] = useState(false);
  const [confirmClean, setConfirmClean] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const buildAuditQuery = (nextAction = actionFilter, nextQ = appliedQuery, nextStart = startDate, nextEnd = endDate) => {
    const params = new URLSearchParams();
    if (nextAction) params.set("action", nextAction);
    if (nextQ) params.set("q", nextQ);
    if (nextStart) params.set("start", nextStart);
    if (nextEnd) params.set("end", nextEnd);
    return params;
  };

  const loadSystem = () => {
    request<SystemInfo>("/admin/system").then(setInfo, (reason: Error) => setError(reason.message));
  };

  const loadStorage = (refresh = false) => {
    setStorageLoading(true);
    request<StorageStats>(refresh ? "/admin/storage?refresh=true" : "/admin/storage")
      .then((stor) => {
        if (stor && Array.isArray(stor.workspaces)) setStorage(stor);
      }, () => undefined)
      .finally(() => setStorageLoading(false));
  };

  const loadAudit = async (
    nextAction = actionFilter,
    nextOffset = offset,
    nextQ = appliedQuery,
    nextStart = startDate,
    nextEnd = endDate,
  ) => {
    setLoading(true);
    setError("");
    try {
      const auditParams = buildAuditQuery(nextAction, nextQ, nextStart, nextEnd);
      auditParams.set("limit", String(PAGE_SIZE));
      auditParams.set("offset", String(nextOffset));
      const audit = await request<AuditLogPage>(`/admin/audit-logs?${auditParams.toString()}`);
      setLogs(audit);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSystem();
    loadStorage(false);
    void loadAudit();
  }, []);

  const runCleanup = async () => {
    setCleaning(true);
    setError("");
    setNotice("");
    try {
      const res = await request<CleanupResult>("/admin/storage/cleanup", {
        method: "POST",
        body: JSON.stringify({
          prune_model_events: pruneEvents,
          older_than_days: pruneDays,
          prune_expired_sessions: pruneSessions,
          vacuum_dbs: vacuumDbs,
        }),
      });
      setConfirmClean(false);
      const lockedNote = res.skipped_locked_dbs ? `（${res.skipped_locked_dbs} 个忙库已安全跳过）` : "";
      setNotice(`清理完成：清除模型事件 ${res.deleted_model_events} 条、过期认证记录 ${res.deleted_auth_records} 条，释放 ${formatBytes(res.freed_bytes)}${lockedNote}。`);
      loadStorage(true);
      void loadAudit();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setCleaning(false);
    }
  };

  const handleExportAudit = async () => {
    setExporting(true);
    setError("");
    try {
      const params = buildAuditQuery();
      await downloadFile(`/admin/audit-logs/export?${params.toString()}`, "tuantuan-audit-logs.csv");
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setExporting(false);
    }
  };

  return (
    <>
      <Toast tone={error ? "error" : "success"} message={error || notice} onClose={() => { setError(""); setNotice(""); }} />

      <section className="panel">
        <div className="panel-header">
          <h2>运行环境</h2>
          <span className="spacer" />
          <button type="button" className="small" onClick={loadSystem}>
            <Icon name="refresh" /> 刷新
          </button>
        </div>
        {!info ? <LoadingBlock /> : (
          <dl>
            <dt>版本</dt><dd>{info.version}</dd>
            <dt>实例标识</dt><dd>{info.instance_id}</dd>
            <dt>数据库状态</dt>
            <dd>
              <StatusBadge tone={info.database.status === "ready" ? "success" : "warning"}>{info.database.status}</StatusBadge>
              {info.database.schema_version ? ` · Schema v${info.database.schema_version}` : ""}
            </dd>
            {info.database.database_path && (<><dt>数据路径</dt><dd>{info.database.database_path}</dd></>)}
          </dl>
        )}
      </section>

      {storage && Array.isArray(storage.workspaces) && (
        <section className="panel">
          <div className="panel-header">
            <h2>工作区存储占用与安全清理</h2>
            <span className="spacer" />
            <button type="button" className="small" disabled={storageLoading} onClick={() => loadStorage(true)}>
              <Icon name="refresh" /> {storageLoading ? "扫描中…" : "重新扫描"}
            </button>
            <button type="button" className="small danger" disabled={!pruneEvents && !pruneSessions && !vacuumDbs} onClick={() => setConfirmClean(true)}>
              清理超期数据
            </button>
          </div>
          <div className="metrics-grid">
            <MetricCard label="总数据占用" value={formatBytes(storage.total_bytes)} />
            <MetricCard label="用户工作区合计" value={formatBytes(storage.workspaces_total_bytes)} hint={`${storage.workspaces.length} 个工作区`} />
            <MetricCard label="平台与认证库" value={formatBytes(storage.platform_db_bytes + storage.auth_db_bytes)} />
            <MetricCard label="头像文件" value={formatBytes(storage.avatars_bytes)} />
          </div>
          <div className="row">
            <label className="inline">
              <input type="checkbox" checked={pruneEvents} onChange={(event) => setPruneEvents(event.target.checked)} />
              清理超期模型事件（保留平台日汇总），超过
              <input type="number" className="input-xs" min={7} max={365} aria-label="保留天数" value={pruneDays} onChange={(event) => setPruneDays(Number(event.target.value || 30))} />
              天
            </label>
            <label className="inline">
              <input type="checkbox" checked={pruneSessions} onChange={(event) => setPruneSessions(event.target.checked)} />
              清理过期会话与登录锁记录
            </label>
            <label className="inline">
              <input type="checkbox" checked={vacuumDbs} onChange={(event) => setVacuumDbs(event.target.checked)} />
              尝试压缩数据库 (VACUUM)
            </label>
          </div>
          {storage.workspaces.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>用户</th><th className="num">总占用</th><th className="num">数据库</th><th className="num">附件目录</th><th className="num">其他</th></tr>
                </thead>
                <tbody>
                  {storage.workspaces.slice(0, 10).map((ws) => (
                    <tr key={ws.user_id}>
                      <td>{ws.email}</td>
                      <td className="num"><strong>{formatBytes(ws.total_bytes)}</strong></td>
                      <td className="num">{formatBytes(ws.db_bytes)}</td>
                      <td className="num">{formatBytes(ws.attachments_bytes)}</td>
                      <td className="num">{formatBytes(ws.other_bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <section className="panel">
        <div className="panel-header">
          <h2>管理操作审计日志</h2>
          <span className="spacer" />
          <button type="button" className="small" disabled={exporting} onClick={() => void handleExportAudit()}>
            <Icon name="download" /> {exporting ? "导出中…" : "导出 CSV"}
          </button>
        </div>

        <div className="row">
          <form
            className="row"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = query.trim();
              setAppliedQuery(trimmed);
              setOffset(0);
              void loadAudit(actionFilter, 0, trimmed, startDate, endDate);
            }}
          >
            <span className="search-box">
              <Icon name="search" />
              <input aria-label="搜索审计日志" placeholder="搜索操作人、目标或摘要" value={query} onChange={(event) => setQuery(event.target.value)} />
            </span>
            <button type="submit">搜索</button>
          </form>
          <select
            aria-label="筛选审计操作"
            value={actionFilter}
            onChange={(event) => {
              const next = event.target.value;
              setActionFilter(next);
              setOffset(0);
              void loadAudit(next, 0, appliedQuery, startDate, endDate);
            }}
          >
            {ACTION_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <span className="date-range">
          <input type="date" aria-label="审计开始日期" value={startDate} onChange={(event) => {
            const next = event.target.value;
            setStartDate(next);
            setOffset(0);
            void loadAudit(actionFilter, 0, appliedQuery, next, endDate);
          }} />
          <input type="date" aria-label="审计结束日期" value={endDate} onChange={(event) => {
            const next = event.target.value;
            setEndDate(next);
            setOffset(0);
            void loadAudit(actionFilter, 0, appliedQuery, startDate, next);
          }} />
          </span>
        </div>

        {loading && !logs ? <LoadingBlock /> : !logs?.items.length ? (
          <EmptyState title="暂无审计记录" description="没有符合当前筛选条件的操作日志。" />
        ) : (
          <>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>时间</th><th>操作人</th><th>动作</th><th>目标</th><th>详情摘要</th></tr>
                </thead>
                <tbody>
                  {logs.items.map((item) => (
                    <tr key={item.id}>
                      <td>{formatTime(item.created_at)}</td>
                      <td>{item.actor_email}</td>
                      <td><StatusBadge tone="info">{item.action}</StatusBadge></td>
                      <td>{item.target_type}:{item.target_id}</td>
                      <td>{item.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="row">
              <span className="muted num">共 {logs.total} 条记录</span>
              <span className="spacer" />
              <button type="button" className="small" disabled={offset === 0 || loading} onClick={() => {
                const prev = Math.max(0, offset - PAGE_SIZE);
                setOffset(prev);
                void loadAudit(actionFilter, prev);
              }}>上一页</button>
              <button type="button" className="small" disabled={offset + PAGE_SIZE >= logs.total || loading} onClick={() => {
                const next = offset + PAGE_SIZE;
                setOffset(next);
                void loadAudit(actionFilter, next);
              }}>下一页</button>
            </div>
          </>
        )}
      </section>

      <ConfirmDialog
        open={confirmClean}
        danger
        busy={cleaning}
        title="确认执行存储安全清理"
        description={`将按勾选策略清理超过 ${pruneDays} 天的底层模型明细事件及过期认证会话（绝不会删除用户文档、附件、对话或记忆）。`}
        confirmText="开始清理"
        onCancel={() => setConfirmClean(false)}
        onConfirm={() => void runCleanup()}
      />
    </>
  );
}
