import { TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { App } from "./App";
import { resolveApiBase, type DesktopRuntimeConfig } from "./runtime";
import { isPrivacyPolicyHash, isPublicEntryHash } from "../routing";
import { AuthGate } from "../components/AuthGate";
import { PageLoading } from "../components/PageLoading";
import { PrivacyPolicyPage } from "../features/about/PrivacyPolicyPage";
import { ProductIntroPage } from "../features/about/ProductIntroPage";

export function Bootstrap() {
  const [runtime, setRuntime] = useState<DesktopRuntimeConfig | null>(null);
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
    let cancelled = false;
    void resolveApiBase()
      .then((next) => { if (!cancelled) setRuntime(next); })
      .catch((error: unknown) => {
        if (!cancelled) setRuntime({ startupError: error instanceof Error ? error.message : "无法读取桌面运行配置" });
      });
    return () => { cancelled = true; };
  }, []);

  const publicPage = (signedIn = false) => isPrivacyPolicyHash(entryHash)
    ? <PrivacyPolicyPage returnHash={returnHash} signedIn={signedIn} />
    : <ProductIntroPage returnHash={returnHash} signedIn={signedIn} />;
  // Public pages remain available even if the local service cannot start.
  if (!runtime || runtime.startupError || !runtime.apiBase) {
    if (showPublicPage) return publicPage();
    if (!runtime) return <PageLoading label="正在启动 团团…" />;
    return (
      <main className="page-loading" role="alert">
        <div className="page-loading-copy">
          <TriangleAlert size={20} />
          <span>{runtime.startupError || "本地服务地址不可用，请重新启动 团团。"}</span>
        </div>
      </main>
    );
  }
  return (
    <AuthGate apiBase={runtime.apiBase} publicPage={showPublicPage ? publicPage : undefined}>
      {(accessToken, onLogout, user, updateSession) => (
        <App apiBase={runtime.apiBase!} accessToken={accessToken} onLogout={onLogout} user={user} updateSession={updateSession} />
      )}
    </AuthGate>
  );
}
