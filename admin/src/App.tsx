import { useEffect, useState } from "react";
import { getCurrentAdmin, login, logout, restoreSession } from "./api";
import { ModelsPage } from "./ModelsPage";
import { OverviewPage } from "./OverviewPage";
import { SettingsPage } from "./SettingsPage";
import { SystemPage } from "./SystemPage";
import { Banner, BrandMark, Icon, IconName, LoadingBlock, StatusBadge } from "./ui";
import { UsagePage } from "./UsagePage";
import { UsersPage } from "./UsersPage";

type PageKey = "overview" | "models" | "users" | "usage" | "settings" | "system";

const NAV_ITEMS: { key: PageKey; label: string; description: string; icon: IconName }[] = [
  { key: "overview", label: "总览", description: "核心指标、默认模型健康与运行状态", icon: "overview" },
  { key: "models", label: "模型与供应商", description: "配置平台供应商、模型能力与定价", icon: "models" },
  { key: "users", label: "用户与会话", description: "账号状态、角色权限、在线会话与登录锁管理", icon: "users" },
  { key: "usage", label: "用量与费用", description: "90 天及自定义区间调用趋势、成本统计与导出", icon: "usage" },
  { key: "settings", label: "平台策略", description: "开放注册、调用配额、全站公告与错误率告警", icon: "settings" },
  { key: "system", label: "系统与审计", description: "运行状态、工作区存储清理及审计日志导出", icon: "system" },
];

function parseHashRoute(): PageKey {
  const raw = window.location.hash.replace(/^#\/?/, "").split("?")[0];
  return NAV_ITEMS.some((item) => item.key === raw) ? (raw as PageKey) : "overview";
}

/** 恢复管理员会话，并在权限验证通过后渲染带 Hash 路由的管理控制台。 */
export function App() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState<PageKey>(() => parseHashRoute());
  const [error, setError] = useState("");

  useEffect(() => {
    const syncRoute = () => setPage(parseHashRoute());
    window.addEventListener("hashchange", syncRoute);
    return () => window.removeEventListener("hashchange", syncRoute);
  }, []);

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

  const navigate = (next: PageKey) => {
    window.location.hash = `#/${next}`;
    setPage(next);
  };

  if (signedIn === null) {
    return (
      <main className="auth-shell">
        <LoadingBlock text="正在验证管理权限…" />
      </main>
    );
  }

  if (!signedIn) {
    return (
      <main className="auth-shell">
        <section className="auth-card">
          <div className="row">
            <BrandMark />
            <div>
              <h1>团团管理后台</h1>
              <p className="muted">请使用平台管理员账号登录控制台</p>
            </div>
          </div>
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
            <label>
              管理员邮箱
              <input name="email" type="email" placeholder="admin@example.com" required />
            </label>
            <label>
              密码
              <input name="password" type="password" placeholder="输入登录密码" required />
            </label>
            <button className="primary" disabled={busy}>{busy ? "正在登录…" : "登录"}</button>
          </form>
          <Banner tone="error" message={error} onClose={() => setError("")} />
        </section>
      </main>
    );
  }

  const admin = getCurrentAdmin();
  const current = NAV_ITEMS.find((item) => item.key === page) ?? NAV_ITEMS[0];

  return (
    <div className="admin-shell">
      <aside className="sidebar" aria-label="主导航">
        <div className="brand">
          <BrandMark />
          <div className="brand-copy">
            <strong>团团控制台</strong>
            <span className="muted">平台管理端</span>
          </div>
        </div>
        <nav className="nav-list" aria-label="页面">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.key}
              type="button"
              aria-current={item.key === page ? "page" : undefined}
              className={`nav-item ${item.key === page ? "active" : ""}`}
              onClick={() => navigate(item.key)}
            >
              <Icon name={item.icon} />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div className="topbar-title">
            <h1>{current.label}</h1>
            <span className="muted">{current.description}</span>
          </div>
          <span className="spacer" />
          <div className="row">
            {admin?.email && <span className="muted topbar-email">{admin.email}</span>}
            <StatusBadge tone="info">管理员</StatusBadge>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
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
              }}
            >
              <Icon name="logout" /> 退出
            </button>
          </div>
        </header>

        <main className="content">
          <Banner tone="error" message={error} onClose={() => setError("")} />
          {page === "overview" && <OverviewPage onNavigate={navigate} />}
          {page === "models" && <ModelsPage />}
          {page === "users" && <UsersPage />}
          {page === "usage" && <UsagePage />}
          {page === "settings" && <SettingsPage />}
          {page === "system" && <SystemPage />}
        </main>
      </div>
    </div>
  );
}
