import { Sparkles, X } from "lucide-react";
import { FormEvent, useState } from "react";
import { createApiClient } from "../api/client";
import type { AuthUser } from "../features/auth/session";
import { avatarPresets, type AvatarPreset } from "../features/settings/avatar-presets";
import { presetAvatarFile } from "../features/settings/avatar-raster";
import { BrandWordmark } from "./BrandWordmark";
import { PresetAvatarPicker } from "../features/settings/PresetAvatarPicker";

type Props = {
  apiBase: string;
  accessToken: string;
  user: AuthUser;
  onUpdated: (nextUser: AuthUser) => void;
  onDismiss: () => void;
};

/** 首次新注册后的轻量资料引导弹窗，可随时跳过。 */
export function AccountOnboardingModal({ apiBase, accessToken, user, onUpdated, onDismiss }: Props) {
  const [displayName, setDisplayName] = useState(user.display_name || "");
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const fetchJson = createApiClient(apiBase, accessToken);
      let nextUser = user;
      const cleanName = displayName.trim();
      if (cleanName) {
        const res = await fetchJson<{ user: AuthUser }>("/auth/me", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ display_name: cleanName }),
        });
        nextUser = res.user;
      }
      if (selectedPresetId) {
        const preset: AvatarPreset | undefined = avatarPresets.find((item) => item.id === selectedPresetId);
        if (preset) {
          const file = await presetAvatarFile(preset);
          const body = new FormData();
          body.append("file", file);
          const avatarRes = await fetchJson<{ user: AuthUser }>("/auth/me/avatar", { method: "POST", body });
          nextUser = avatarRes.user;
        }
      }
      onUpdated(nextUser);
      onDismiss();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存资料失败，可先跳过稍后在设置中修改。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-onboarding-backdrop" role="dialog" aria-modal="true" aria-labelledby="auth-onboarding-title">
      <form className="auth-onboarding-card" onSubmit={(event) => void submit(event)}>
        <header className="auth-onboarding-header">
          <span className="auth-onboarding-badge"><Sparkles size={16} aria-hidden="true" /></span>
          <div>
            <h2 id="auth-onboarding-title">欢迎加入 <BrandWordmark /></h2>
            <p>花 5 秒设置昵称和头像，以后也可以在设置中随时更改。</p>
          </div>
          <button type="button" className="auth-onboarding-close" aria-label="跳过资料设置" disabled={busy} onClick={onDismiss}>
            <X size={16} />
          </button>
        </header>
        <label className="auth-onboarding-name" htmlFor="auth-onboarding-display-name">
          <span>昵称</span>
          <input
            id="auth-onboarding-display-name"
            type="text"
            maxLength={40}
            placeholder="怎么称呼你（选填）"
            value={displayName}
            disabled={busy}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        </label>
        <div className="auth-onboarding-avatars">
          <span className="auth-onboarding-label">挑一个奶龙头像（选填）</span>
          <PresetAvatarPicker
            presets={avatarPresets}
            activeId={selectedPresetId}
            busyId={null}
            disabled={busy}
            onSelect={(preset) => setSelectedPresetId((prev) => (prev === preset.id ? null : preset.id))}
          />
        </div>
        {error ? <p className="auth-error" role="alert">{error}</p> : null}
        <footer className="auth-onboarding-actions">
          <button type="button" className="auth-secondary-button" disabled={busy} onClick={onDismiss}>先跳过</button>
          <button type="submit" className="auth-submit" disabled={busy}>{busy ? "正在保存…" : "完成并开始"}</button>
        </footer>
      </form>
    </div>
  );
}
