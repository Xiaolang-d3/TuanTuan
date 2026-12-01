import { useEffect, useState } from "react";
import { UsageRow, request } from "./api";

export function UsagePage() {
  const [days, setDays] = useState(30);
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [error, setError] = useState("");
  useEffect(() => { request<UsageRow[]>(`/admin/usage?days=${days}`).then(setRows, (reason) => setError(reason.message)); }, [days]);

  return (
    <section>
      <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
        {[7, 30, 90].map((item) => <option key={item} value={item}>近 {item} 天</option>)}
      </select>
      {error && <p className="error">{error}</p>}
      <table>
        <thead><tr><th>用户</th><th>模型</th><th>调用</th><th>失败</th><th>输入 token</th><th>输出 token</th><th>费用(USD)</th></tr></thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.user_id}-${row.profile_id}`}>
              <td>{row.email}</td><td>{row.model_name}</td><td>{row.calls}</td><td>{row.errors}</td>
              <td>{row.input_tokens}</td><td>{row.output_tokens}</td><td>{row.cost_usd?.toFixed(4) ?? "-"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
