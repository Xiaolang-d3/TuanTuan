import { useEffect, useState } from "react";
import { AdminUser, request } from "./api";

export function UsersPage() {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [error, setError] = useState("");
  const load = () => request<AdminUser[]>("/admin/users").then(setUsers, (reason) => setError(reason.message));
  useEffect(() => { void load(); }, []);

  return (
    <section>
      {error && <p className="error">{error}</p>}
      <table>
        <tbody>
          {users.map((user) => (
            <tr key={user.id}>
              <td>{user.email}</td>
              <td>{user.display_name}</td>
              <td>
                <select
                  value={user.role}
                  onChange={(event) =>
                    request(`/admin/users/${user.id}/role`, { method: "PATCH", body: JSON.stringify({ role: event.target.value }) })
                      .then(() => { setError(""); return load(); }, (reason) => setError(reason.message))}
                >
                  <option value="admin">管理员</option>
                  <option value="user">普通用户</option>
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
