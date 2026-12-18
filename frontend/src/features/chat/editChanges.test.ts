// @vitest-environment node
import { expect, it } from "vitest";
import { Schema } from "@tiptap/pm/model";
import { align, compareBlocks, mergeChanges, sourceRange } from "./editChanges";

it.each([
  ["相同\n\n甲\n\n相同", "相同\n\n乙\n\n相同"],
  ["第一段\n\n第二段", "新增\n\n第一段\n\n第二段\n\n结尾"],
  ["第一段\n\n第二段", "第二段"],
  ["甲\n\n乙\n\n丙", "甲\n\n丙"],
  ["## 预算\n\n~~~js\n\nfoo()\n~~~", "## 预算\n\n~~~js\n\nbar()\n~~~"],
  ["第一段\r\n\r\n第二段\r\n", "换行\n\n测试\n"],
  ["段落一\n\n段落二", "合并段落"],
  ["", "新建笔记"]
])("round trips both review outcomes for %s", (before, after) => {
  const parts = compareBlocks(before, after);
  expect(mergeChanges(parts, [])).toBe(before);
  expect(mergeChanges(parts, [], true)).toBe(after);
  expect(mergeChanges(parts, parts.map(() => 1))).toBe(after);
  expect(mergeChanges(parts, parts.map(() => -1), true)).toBe(before);
});

it("combines deletion, acceptance and rejected insertion at their original positions", () => {
  const changes = compareBlocks("甲\n\n乙\n\n丙\n\n丁", "甲\n\n丙\n\n新丁\n\n戊");
  expect(mergeChanges(changes, [0, 1, 0, 1, -1])).toBe("甲\n\n丙\n\n新丁");
});

it("keeps code fences intact and skips unchanged anchors", () => {
  const changes = compareBlocks("甲\n\n~~~txt\n\n乙\n~~~\n\n丙", "甲\n\n~~~txt\n\n丁\n~~~\n\n丙");
  expect(changes).toHaveLength(3);
  expect(changes[1].before).toContain("~~~txt\n\n乙\n~~~");
});

it("keeps long input bounded and preserves emoji", () => {
  const before = Array.from("🌿".repeat(900));
  const after = Array.from("🌊".repeat(900));
  expect(align(before, after).map(part => part.after)).toEqual(after);
});

const schema = new Schema({ nodes: { doc: { content: "text*" }, text: {} } });
const doc = schema.node("doc", null, schema.text("杭州杭州西湖"));

it("tracks repeated text inside bold markup without replacing the first occurrence", () => {
  expect(sourceRange("杭州**杭州**西湖", doc, 2, 4)).toEqual([4, 6]);
});

it("includes paired marks when extending a selection beyond the formatted text", () => {
  expect(sourceRange("杭州**杭州**西湖", doc, 2, 6)).toEqual([2, 10]);
});

it("stops if the selection would break an unmatched formatting delimiter", () => {
  expect(sourceRange("杭州**杭州**西湖", doc, 3, 6)).toBeUndefined();
});
