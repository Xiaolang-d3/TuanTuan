import { useEffect, useMemo, useState } from "react";
import { UsageReport, downloadFile, request } from "./api";
import { Banner, EmptyState, Icon, LoadingBlock, MetricCard, Toast, UsageTrendChart } from "./ui";

type SortKey = "calls" | "errors" | "input_tokens" | "output_tokens" | "cost_usd";

function hashQuery(): string {
  const [, qs = ""] = window.location.hash.split("?");
  return new URLSearchParams(qs).get("q") ?? "";
}

export function UsagePage() {
  const [days, setDays] = useState<7 | 30 | 90 | 0>(30);
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [report, setReport] = useState<UsageReport>();
  const [query, setQuery] = useState(() => hashQuery());
  const [sortKey, setSortKey] = useState<SortKey>("calls");
  const [sortDesc, setSortDesc] = useState(true);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const onHash = () => {
      const next = hashQuery();
      if (next) setQuery(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const buildQuery = () => {
    const params = new URLSearchParams();
    if (days === 0 && (startDate || endDate)) {
      if (startDate) params.set("start", startDate);
      if (endDate) params.set("end", endDate);
    } else {
      params.set("days", String(days || 30));
    }
    return params.toString();
  };

  const load = () => {
    if (days === 0 && !startDate && !endDate) return;
    setLoading(true);
    setError("");
    request<UsageReport>(`/admin/usage/report?${buildQuery()}`)
      .then(setReport, (reason: Error) => setError(reason.message))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (days !== 0) load();
  }, [days]);

  const filtered = useMemo(() => {
    const rows = report?.rows ?? [];
    const keyword = query.trim().toLowerCase();
    const list = keyword
      ? rows.filter((row) => row.email.toLowerCase().includes(keyword) || row.model_name.toLowerCase().includes(keyword))
      : rows;
    return [...list].sort((a, b) => {
      const av = a[sortKey] ?? -1;
      const bv = b[sortKey] ?? -1;
      return sortDesc ? bv - av : av - bv;
    });
  }, [report, query, sortKey, sortDesc]);

  const summary = report?.summary;

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDesc(!sortDesc);
    else {
      setSortKey(key);
      setSortDesc(true);
    }
  };

  const handleExport = async () => {
    setExporting(true);
    setError("");
    try {
      await downloadFile(`/admin/usage/export?${buildQuery()}`, `tuantuan-usage-${report?.start_date ?? "report"}.csv`);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setExporting(false);
    }
  };

  return (
    <>
      <Toast tone="error" message={error} onClose={() => setError("")} />
      <div className="metrics-grid">
        <MetricCard
          label="总调用次数"
          value={(summary?.calls ?? 0).toLocaleString()}
          hint={report ? `${report.start_date} ~ ${report.end_date}` : undefined}
        />
        <MetricCard
          label="失败次数"
          value={(summary?.errors ?? 0).toLocaleString()}
          hint={summary?.success_rate !== null && summary?.success_rate !== undefined ? `成功率 ${summary.success_rate}%` : "暂无调用"}
        />
        <MetricCard
          label="总 Token"
          value={summary ? (summary.input_tokens + summary.output_tokens).toLocaleString() : "0"}
          hint={summary?.avg_latency_ms != null ? `平均延迟 ${summary.avg_latency_ms} ms` : undefined}
        />
        <MetricCard
          label="估算费用 (USD)"
          value={summary?.cost_usd !== null && summary?.cost_usd !== undefined ? `$${summary.cost_usd.toFixed(4)}` : "-"}
          hint="平台日汇总表长期留存（UTC+8）"
        />
      </div>

      {report && (
        <section className="panel">
          <div className="panel-header">
            <h2>每日调用趋势</h2>
            <span className="spacer" />
            <span className="muted"><span className="legend-dot legend-ok" />主指标</span>
            <span className="muted"><span className="legend-dot legend-err" />失败</span>
          </div>
          <UsageTrendChart points={report.daily} />
        </section>
      )}

      <section className="panel">
        <div className="panel-header">
          <select aria-label="统计周期" value={days} onChange={(event) => setDays(Number(event.target.value) as 7 | 30 | 90 | 0)}>
            <option value={7}>近 7 天</option>
            <option value={30}>近 30 天</option>
            <option value={90}>近 90 天</option>
            <option value={0}>自定义区间</option>
          </select>
          {days === 0 && (
            <>
              <input type="date" aria-label="开始日期" value={startDate} onChange={(event) => setStartDate(event.target.value)} />
              <span>至</span>
              <input type="date" aria-label="结束日期" value={endDate} onChange={(event) => setEndDate(event.target.value)} />
              <button type="button" onClick={load} disabled={!startDate && !endDate}>查询</button>
            </>
          )}
          <span className="search-box">
            <Icon name="search" />
            <input aria-label="筛选用量" placeholder="筛选用户或模型" value={query} onChange={(event) => setQuery(event.target.value)} />
          </span>
          {query && <button type="button" className="small ghost" onClick={() => setQuery("")}>清空</button>}
          <span className="spacer" />
          <button type="button" disabled={exporting || !report} onClick={() => void handleExport()}>
            <Icon name="download" /> {exporting ? "导出中…" : "导出 CSV"}
          </button>
        </div>

        <Banner tone="error" message={error} onClose={() => setError("")} />

        {loading && !report ? <LoadingBlock /> : !filtered.length ? (
          <EmptyState title="暂无平台模型用量数据" description="当前统计窗口内没有匹配的平台模型调用记录。" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>用户</th>
                  <th>模型</th>
                  <th className="num"><button type="button" className="sort-btn" onClick={() => toggleSort("calls")}>调用</button></th>
                  <th className="num"><button type="button" className="sort-btn" onClick={() => toggleSort("errors")}>失败</button></th>
                  <th className="num"><button type="button" className="sort-btn" onClick={() => toggleSort("input_tokens")}>输入 token</button></th>
                  <th className="num"><button type="button" className="sort-btn" onClick={() => toggleSort("output_tokens")}>输出 token</button></th>
                  <th className="num"><button type="button" className="sort-btn" onClick={() => toggleSort("cost_usd")}>费用(USD)</button></th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((row) => (
                  <tr key={`${row.user_id}-${row.profile_id}-${row.model_name}`}>
                    <td>{row.email}</td>
                    <td>{row.model_name}</td>
                    <td className="num">{row.calls.toLocaleString()}</td>
                    <td className="num">{row.errors.toLocaleString()}</td>
                    <td className="num">{row.input_tokens.toLocaleString()}</td>
                    <td className="num">{row.output_tokens.toLocaleString()}</td>
                    <td className="num">{row.cost_usd !== null ? row.cost_usd.toFixed(4) : "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
