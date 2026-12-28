import { readStorageItem } from "../../storage";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import "./global-theme.css";

/** 应用接受的主题偏好。 */
export type ThemePreference = "light" | "dark";
export type ResolvedTheme = ThemePreference;
export const THEME_STORAGE_KEY = "tuantuan-theme";
/** 判断存储中的值是否是当前支持的主题偏好。 */
export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "light" || value === "dark";
}
function readTheme(): ThemePreference {
  try { const saved = readStorageItem(THEME_STORAGE_KEY); return isThemePreference(saved) ? saved : "light"; }
  catch { return "light"; }
}
function persistTheme(value: ThemePreference) {
  try { localStorage.setItem(THEME_STORAGE_KEY, value); } catch { /* The current window still updates when storage is unavailable. */ }
}
/** 为独立预览提供与应用组件一致的主题状态和切换操作。 */
export const ThemeContext = createContext<{
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (preference: ThemePreference) => void;
  migrateHomeTheme: (accountKey: string) => void;
} | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setValue] = useState<ThemePreference>(readTheme);
  const resolved: ResolvedTheme = preference;
  const setPreference = useCallback((value: ThemePreference) => { setValue(value); persistTheme(value); }, []);
  const migrateHomeTheme = useCallback((accountKey: string) => {
    try {
      const saved = readStorageItem(THEME_STORAGE_KEY);
      // 历史蓝色偏好按浅色显示，优先于旧的账号级设置。
      if (isThemePreference(saved) || saved === "blue") return;
      const legacy = readStorageItem(`tuantuan-home-theme:${accountKey}`);
      if (legacy === "light" || legacy === "dark") {
        setPreference(legacy);
        localStorage.removeItem(`tuantuan-home-theme:${accountKey}`);
      }
    } catch { /* Legacy preferences are optional. */ }
  }, [setPreference]);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.style.colorScheme = resolved === "dark" ? "dark" : "light";
  }, [resolved]);
  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY || event.key === null) setValue(readTheme());
    };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, []);
  const value = useMemo(() => ({ preference, resolved, setPreference, migrateHomeTheme }), [preference, resolved, setPreference, migrateHomeTheme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("ThemeProvider is required");
  return value;
}
