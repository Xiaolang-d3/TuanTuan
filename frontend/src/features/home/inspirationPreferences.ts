import { readStorageItem, writeStorageItem } from "../../storage";

/** 首页灵感的账号偏好，只记录条目 ID 和个性化开关。 */
export type Preferences = {
  favorites: string[];
  pinned: string[];
  recent: string[];
  personalized: boolean;
};

const recentLimit = 10;

function storageKey(accountKey?: string) {
  return `tuantuan-home-inspiration-preferences:${accountKey || ""}`;
}

function readIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))];
}

/** 读取指定账号或访客的本地偏好，存储缺失或损坏时返回默认值。 */
export function loadPreferences(accountKey?: string): Preferences {
  const raw = readStorageItem(storageKey(accountKey));
  const defaults = { favorites: [], pinned: [], recent: [], personalized: true };
  if (!raw) return defaults;
  try {
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== "object") return defaults;
    return {
      favorites: "favorites" in data ? readIds(data.favorites) : [],
      pinned: "pinned" in data ? readIds(data.pinned) : [],
      recent: "recent" in data ? readIds(data.recent).slice(0, recentLimit) : [],
      personalized: !("personalized" in data && data.personalized === false),
    };
  } catch {
    return defaults;
  }
}

/** 保存指定账号或访客的偏好，存储不可用时返回 false。 */
export function savePreferences(value: Preferences, accountKey?: string): boolean {
  const { favorites, pinned, recent, personalized } = value;
  return writeStorageItem(storageKey(accountKey), JSON.stringify({ favorites, pinned, recent, personalized }));
}

/** 将本次使用的条目 ID 移到最近记录首位，返回更新后的偏好。 */
export function recordUse(value: Preferences, id: string): Preferences {
  return { ...value, recent: [id, ...value.recent.filter(item => item !== id)].slice(0, recentLimit) };
}

/** 按近期使用和收藏的分类排列全部文字示例，无有效偏好时按精选优先返回。 */
export function recommend<T extends { id: string; category: string; featured?: boolean }>(
  items: readonly T[], prefs: Preferences,
): T[] {
  const scores = new Map<string, number>();
  if (prefs.personalized) {
    for (const item of items) {
      const index = prefs.recent.indexOf(item.id);
      const weight = (index < 0 ? 0 : recentLimit - index) + (prefs.favorites.includes(item.id) ? recentLimit : 0);
      if (weight) scores.set(item.category, (scores.get(item.category) ?? 0) + weight);
    }
  }
  const ranked = [...items].sort((a, b) =>
    (scores.get(b.category) ?? 0) - (scores.get(a.category) ?? 0) || Number(!!b.featured) - Number(!!a.featured)
  );
  // 同类占满首屏时，将排序最靠前的其他分类提到第三位。
  const other = ranked.findIndex(item => item.category !== ranked[0].category);
  if (other >= 3) ranked.splice(2, 0, ...ranked.splice(other, 1));
  return ranked;
}
