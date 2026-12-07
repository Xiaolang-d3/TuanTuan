import { Moon, Sun } from "lucide-react";
import { useTheme, type ThemePreference } from "../features/appearance/ThemeProvider";

const themes = {
  light: { label: "浅色", Icon: Sun },
  dark: { label: "深色", Icon: Moon }
};

export function ThemeToggleButton({ className, icons }: {
  className: string;
  icons?: Partial<Record<ThemePreference, typeof Sun>>;
}) {
  const { preference, setPreference } = useTheme();
  const next = preference === "light" ? "dark" : "light";
  const current = themes[preference];
  const label = `当前${current.label}，点击切换到${themes[next].label}`;
  const Icon = icons?.[preference] ?? current.Icon;

  return (
    <button className={className} type="button" onClick={() => setPreference(next)} aria-label={label} title={label}>
      <Icon size={18} aria-hidden="true" />
    </button>
  );
}
