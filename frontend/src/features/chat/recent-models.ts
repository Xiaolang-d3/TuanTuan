/** Identity is the connection plus model name, not the display name alone. */
export type RecentModel = { connectionId: string; modelName: string };
export function recentModelKey(model: RecentModel) {
  return JSON.stringify([model.connectionId, model.modelName]);
}
export function rememberRecentModel(previous: readonly RecentModel[], target: RecentModel): RecentModel[] {
  const key = recentModelKey(target);
  return [target, ...previous.filter(model => recentModelKey(model) !== key)].slice(0, 12);
}
/** No invented entries: only current directory options may be shown. */
export function quickModelKeys(current: RecentModel | undefined, history: readonly RecentModel[], available: ReadonlySet<string>): string[] {
  if (!current || !available.has(recentModelKey(current))) return [];
  const keys = Array.from(new Set([current, ...history].map(recentModelKey))).filter(key => available.has(key)).slice(0, 3);
  return keys.length > 1 ? keys : [];
}

// Session storage survives reloads but is not shared across browser tabs/accounts.
// Callers supply the explicit API-base/account namespace, never an access token.
const RECENT_PREFIX = "tuantuan-recent-models:";
export function readRecentModels(scope?: string): RecentModel[] {
  if (!scope) return [];
  try {
    const raw = window.sessionStorage.getItem(RECENT_PREFIX + scope);
    if (!raw || raw.length > 64_000) return [];
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    const result: RecentModel[] = [];
    for (const value of values.slice(0, 12)) {
      if (!value || typeof value.connectionId !== "string" || !value.connectionId || value.connectionId.length > 256 || typeof value.modelName !== "string" || !value.modelName || value.modelName.length > 2048) continue;
      const item = { connectionId: value.connectionId, modelName: value.modelName };
      if (!result.some(previous => recentModelKey(previous) === recentModelKey(item))) result.push(item);
    }
    return result;
  } catch { return []; }
}
export function persistRecentModels(scope: string | undefined, items: readonly RecentModel[]) {
  if (!scope) return;
  try { window.sessionStorage.setItem(RECENT_PREFIX + scope, JSON.stringify(items.slice(0, 12))); }
  catch { /* Keep the in-memory history when storage is unavailable. */ }
}
