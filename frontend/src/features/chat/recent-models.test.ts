import { describe, expect, it } from "vitest";
import { quickModelKeys, recentModelKey, rememberRecentModel, readRecentModels, persistRecentModels } from "./recent-models";

const model = (connectionId: string, modelName = "shared") => ({ connectionId, modelName });
const a = model("a"), b = model("b"), c = model("c"), d = model("d");
const keys = (...models: ReturnType<typeof model>[]) => new Set(models.map(recentModelKey));

describe("recent model selection", () => {
  it("preserves service identity, recency and a bounded history", () => {
    expect(rememberRecentModel([a, b, c], b)).toEqual([b, a, c]);
    expect(rememberRecentModel(Array.from({ length: 20 }, (_, i) => model(String(i))), a)).toHaveLength(12);
  });
  it("puts the current choice first, excludes duplicates and removed directory entries", () => {
    expect(quickModelKeys(a, [b, b, d, a, c], keys(a, b, c))).toEqual([a, b, c].map(recentModelKey));
    expect(quickModelKeys(a, [a, d], keys(a, b))).toEqual([]);
    expect(quickModelKeys(a, [b], keys(b))).toEqual([]);
    expect(quickModelKeys(undefined, [b], keys(b))).toEqual([]);
  });
});

it("restores only valid history for the explicit account and API scope", () => {
  const a = JSON.stringify(["https://a.example", "account-a"]);
  const b = JSON.stringify(["https://a.example", "account-b"]);
  try {
    const items = [{ connectionId: "connection", modelName: "model-a" }];
    persistRecentModels(a, items);
    expect(readRecentModels(a)).toEqual(items);
    expect(readRecentModels(b)).toEqual([]);
    expect(readRecentModels()).toEqual([]);
    window.sessionStorage.setItem("tuantuan-recent-models:" + a, JSON.stringify([...items, ...items, { modelName: "invalid" }]));
    expect(readRecentModels(a)).toEqual(items);
    window.sessionStorage.setItem("tuantuan-recent-models:" + a, "invalid JSON");
    expect(readRecentModels(a)).toEqual([]);
  } finally { window.sessionStorage.removeItem("tuantuan-recent-models:" + a); window.sessionStorage.removeItem("tuantuan-recent-models:" + b); }
});
