// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatRichBlocksForCopy } from "./rich-copy";

describe("formatRichBlocksForCopy", () => {
  it("converts cards and chart blocks into readable text and strips choices", () => {
    const markdown = [
      "为你整理重点：",
      "",
      "```cards",
      JSON.stringify({
        title: "核心速览",
        items: [
          { title: "常规日门票", badge: "官方", value: "¥475 起", summary: "提前购票更划算", points: ["支持儿童票"] }
        ]
      }),
      "```",
      "",
      "```chart",
      JSON.stringify({
        type: "bar",
        title: "排队时长对比",
        unit: "分钟",
        categories: ["热力追踪", "飞跃地平线"],
        series: [{ name: "工作日", data: [65, 55] }]
      }),
      "```",
      "",
      "```choices",
      JSON.stringify({
        title: "继续看哪部分？",
        items: [{ label: "亲子路线", send: "生成亲子路线" }]
      }),
      "```",
      "",
      "```timeline",
      JSON.stringify({
        title: "推荐动线",
        items: [{ time: "07:30", title: "入园", badge: "早享卡", description: "避开高峰" }]
      }),
      "```"
    ].join("\n");

    const copied = formatRichBlocksForCopy(markdown);
    expect(copied).toContain("为你整理重点：");
    expect(copied).toContain("核心速览\n- 常规日门票（官方 · ¥475 起）：提前购票更划算；支持儿童票");
    expect(copied).toContain("排队时长对比\n- 热力追踪：65分钟\n- 飞跃地平线：55分钟");
    expect(copied).toContain("推荐动线\n- 07:30 入园（早享卡）：避开高峰");
    expect(copied).not.toContain("```cards");
    expect(copied).not.toContain("```chart");
    expect(copied).not.toContain("```timeline");
    expect(copied).not.toContain("```choices");
    expect(copied).not.toContain("亲子路线");
  });

  it("keeps ordinary markdown and normal code blocks intact", () => {
    const source = "普通文本\n\n```python\nprint('hello')\n```";
    expect(formatRichBlocksForCopy(source)).toBe(source);
  });

  it("strips grouped multi-dimensional choices blocks when copying", () => {
    const markdown = [
      "结论如下：",
      "",
      "```choices",
      JSON.stringify({
        title: "偏好筛选",
        groups: [{ label: "节奏", multiple: false, options: ["轻松", "紧凑"] }]
      }),
      "```"
    ].join("\n");
    expect(formatRichBlocksForCopy(markdown)).toBe("结论如下：");
  });
});
