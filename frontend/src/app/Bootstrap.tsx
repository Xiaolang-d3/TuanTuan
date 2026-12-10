import { TriangleAlert } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { resolveApiBase, resolveApiBaseSync, type DesktopRuntimeConfig } from "./runtime";
import { supportsCookieSession } from "../api/sessionHeaders";
import { isPrivacyPolicyHash, isPublicEntryHash } from "../routing";
import { readStorageItem } from "../storage";
import { PageLoading } from "../components/PageLoading";
import { PrivacyPolicyPage } from "../features/about/PrivacyPolicyPage";
import { ProductIntroPage } from "../features/about/ProductIntroPage";

const loadApp = () => import("./App");
const loadAuthGate = () => import("../components/AuthGate");
const App = lazy(() => loadApp().then((module) => ({ default: module.App })));
const AuthGate = lazy(() => loadAuthGate().then((module) => ({ default: module.AuthGate })));

export function Bootstrap() {
  const [runtime, setRuntime] = useState<DesktopRuntimeConfig | null>(() => resolveApiBaseSync());
  const [entryHash, setEntryHash] = useState(() => window.location.hash);
  const [returnHash, setReturnHash] = useState(() => isPublicEntryHash(window.location.hash) ? "#/home" : window.location.hash || "#/home");
  const showPublicPage = isPublicEntryHash(entryHash);

  useEffect(() => {
    function syncEntry() {
      const hash = window.location.hash;
      setEntryHash(hash);
      if (!isPublicEntryHash(hash)) setReturnHash(hash || "#/home");
    }
    window.addEventListener("hashchange", syncEntry);
    return () => window.removeEventListener("hashchange", syncEntry);
  }, []);

  useEffect(() => {
    if (showPublicPage) return;
    void loadAuthGate();
    if (readStorageItem("tuantuan-auth-token") || (runtime?.apiBase && supportsCookieSession(runtime.apiBase))) {
      void loadApp();
      void (entryHash.startsWith("#/chat")
        ? import("../components/ChatWorkspace")
        : import("../features/home/HomePage"));
    }
  }, [showPublicPage, runtime?.apiBase, entryHash]);

  useEffect(() => {
    if (runtime) return;
    let cancelled = false;
    void resolveApiBase()
      .then((next) => { if (!cancelled) setRuntime(next); })
      .catch((error: unknown) => {
        if (!cancelled) setRuntime({ startupError: error instanceof Error ? error.message : "无法读取桌面运行配置" });
      });
    return () => { cancelled = true; };
  }, [runtime]);

  const publicPage = (signedIn = false) => isPrivacyPolicyHash(entryHash)
    ? <PrivacyPolicyPage returnHash={returnHash} signedIn={signedIn} />
    : <ProductIntroPage returnHash={returnHash} signedIn={signedIn} />;
  // Public pages remain available even if the local service cannot start.
  if (!runtime || runtime.startupError || !runtime.apiBase) {
    if (showPublicPage) return publicPage();
    if (!runtime) return <PageLoading label="正在启动 团团…" fullScreen />;
    return (
      <main className="page-loading is-fullscreen" role="alert">
        <div className="page-loading-copy">
          <TriangleAlert size={20} />
          <span>{runtime.startupError || "本地服务地址不可用，请重新启动 团团。"}</span>
        </div>
      </main>
    );
  }
  return (
    <Suspense fallback={showPublicPage ? publicPage() : <PageLoading label="正在启动 团团…" fullScreen />}>
      <AuthGate apiBase={runtime.apiBase} publicPage={showPublicPage ? publicPage : undefined}>
        {(accessToken, onLogout, user, updateSession) => (
          <Suspense fallback={<PageLoading label="正在启动 团团…" fullScreen />}>
            <App apiBase={runtime.apiBase!} accessToken={accessToken} onLogout={onLogout} user={user} updateSession={updateSession} />
          </Suspense>
        )}
      </AuthGate>
    </Suspense>
  );
}
