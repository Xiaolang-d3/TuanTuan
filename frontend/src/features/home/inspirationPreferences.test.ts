import { afterEach, expect, it } from "vitest";
import { loadPreferences, recordUse, recommend, savePreferences, type Preferences } from "./inspirationPreferences";

const defaults: Preferences = { favorites: [], pinned: [], recent: [], personalized: true };
const items = [
  { id: "trip", category: "work", featured: true },
  { id: "compare", category: "work", featured: true },
  { id: "flow", category: "work" },
  { id: "review", category: "code" },
  { id: "debug", category: "code" },
  { id: "rfc", category: "code" },
  { id: "ppt", category: "docs", featured: true },
  { id: "summary", category: "docs" },
];

afterEach(() => localStorage.clear());

it("按账号保存灵感 ID 和开关，不保存提示词", () => {
  const prefs = { favorites: ["trip"], pinned: ["custom"], recent: ["debug"], personalized: false };
  const input = { ...prefs, prompt: "私密内容" };
  expect(savePreferences(input, "alice")).toBe(true);
  expect(loadPreferences("alice")).toEqual(prefs);
  expect(loadPreferences("bob")).toEqual(defaults);
  expect(loadPreferences()).toEqual(defaults);
  expect(localStorage.getItem(localStorage.key(0)!)).not.toContain("私密内容");
});

it("损坏的存储不会阻塞加载或重新开启已关闭的个性化", () => {
  savePreferences(defaults);
  const key = localStorage.key(0)!;
  localStorage.setItem(key, "{");
  expect(loadPreferences()).toEqual(defaults);
  localStorage.setItem(key, JSON.stringify({ personalized: false, favorites: [1, "trip", "trip"], recent: {} }));
  expect(loadPreferences()).toEqual({ ...defaults, personalized: false, favorites: ["trip"] });
});

it("最近使用去重、置前且最多保留十条", () => {
  const recent = Array.from({ length: 10 }, (_, i) => String(i));
  const prefs = { ...defaults, recent };
  expect(recordUse(prefs, "6").recent).toEqual(["6", "0", "1", "2", "3", "4", "5", "7", "8", "9"]);
  expect(recordUse(prefs, "10").recent).toEqual(["10", ...recent.slice(0, 9)]);
  expect(prefs.recent[0]).toBe("0");
});

it("无有效偏好或关闭个性化时保持精选优先并保留其余示例", () => {
  for (const prefs of [defaults, { ...defaults, recent: ["removed"] }, { ...defaults, personalized: false, favorites: ["review"] }]) {
    expect(recommend(items, prefs).map(item => item.id)).toEqual(["trip", "compare", "ppt", "flow", "review", "debug", "rfc", "summary"]);
  }
});

it.each(["recent", "favorites"])("根据 %s 优先展示偏好分类，同时首屏保留其他分类", field => {
  const ranked = recommend(items, { ...defaults, [field]: ["debug", "review"] });
  expect(ranked[0].category).toBe("code");
  expect(new Set(ranked.slice(0, 3).map(item => item.category)).size).toBeGreaterThan(1);
  expect(ranked).toHaveLength(items.length);
  expect(ranked).toEqual(expect.arrayContaining(items));
});

it("同批图片按作品偏好排序，关闭个性化后恢复每日顺序", () => {
  const covers = ["a", "b", "c"].map(id => ({ id, category: "视觉创作", image: id + ".webp" }));
  const prefs = { ...defaults, favorites: ["c"], recent: ["b", "c"] };
  expect(recommend(covers, prefs).map(item => item.id)).toEqual(["c", "b", "a"]);
  expect(recommend(covers, { ...prefs, personalized: false })).toEqual(covers);
});
