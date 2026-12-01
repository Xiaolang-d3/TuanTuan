import { useEffect, useState } from "react";
import { login, logout, restoreSession } from "./api";
import { ModelsPage } from "./ModelsPage";
import { UsagePage } from "./UsagePage";
import { UsersPage } from "./UsersPage";

const PAGES = { models: ["模型", ModelsPage], users: ["用户与角色", UsersPage], usage: ["用量", UsagePage] } as const;

/** 恢复管理员会话，并在权限验证通过后显示管理页面。 */
export function App() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState<keyof typeof PAGES>("models");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    restoreSession().then((restored) => {
      if (active) setSignedIn(restored);
    }).catch((reason: Error) => {
      if (!active) return;
      setError(reason.message);
      setSignedIn(false);
    });
    return () => { active = false; };
  }, []);

  if (signedIn === null) return <main role="status">正在验证管理权限…</main>;
  if (!signedIn)
    return (
      <main>
        <h1>团团管理后台</h1>
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy) return;
            const data = new FormData(event.currentTarget);
            setBusy(true);
            setError("");
            try {
              await login(String(data.get("email")), String(data.get("password")));
              setSignedIn(true);
            } catch (reason) {
              setError((reason as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <input name="email" type="email" placeholder="邮箱" required />
          <input name="password" type="password" placeholder="密码" required />
          <button disabled={busy}>登录</button>
        </form>
        {error && <p className="error">{error}</p>}
      </main>
    );

  const Page = PAGES[page][1];
  return (
    <main>
      <nav>
        {(Object.keys(PAGES) as (keyof typeof PAGES)[]).map((key) => (
          <button key={key} className={key === page ? "active" : ""} onClick={() => setPage(key)}>{PAGES[key][0]}</button>
        ))}
        <span className="spacer" />
        <button disabled={busy} onClick={async () => {
          setBusy(true);
          setError("");
          try {
            await logout();
            setSignedIn(false);
          } catch (reason) {
            setError((reason as Error).message);
          } finally {
            setBusy(false);
          }
        }}>退出</button>
      </nav>
      {error && <p className="error">{error}</p>}
      <Page />
    </main>
  );
}
