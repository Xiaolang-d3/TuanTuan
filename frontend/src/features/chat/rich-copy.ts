import { parseInfoCardsSpec } from "../../components/ChatWorkspaceCards";
import { parseChartSpec } from "../../components/ChatWorkspaceChart";
import { parseChoicesSpec } from "../../components/ChatWorkspaceChoices";
import { parseTimelineSpec } from "../../components/ChatWorkspaceTimeline";

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/;

function formatCardsText(body: string): string | null {
  const spec = parseInfoCardsSpec(body);
  if (!spec) return null;
  const lines = spec.title ? [spec.title] : [];
  for (const item of spec.items) {
    const meta = [item.badge, item.value].filter(Boolean).join(" · ");
    const heading = meta ? `${item.title}（${meta}）` : item.title;
    const details = [item.summary, ...item.points].filter(Boolean).join("；");
    const line = details ? `- ${heading}：${details}` : `- ${heading}`;
    lines.push(item.sourceUrl ? `${line} (${item.sourceUrl})` : line);
  }
  return lines.join("\n");
}

function formatChartText(body: string): string | null {
  const spec = parseChartSpec(body);
  if (!spec) return null;
  const heading = [spec.title, spec.subtitle].filter(Boolean).join(" — ");
  const lines = heading ? [heading] : [];
  const unit = spec.unit ?? "";
  if (spec.series.length === 1) {
    const series = spec.series[0];
    spec.categories.forEach((category, index) => {
      lines.push(`- ${category}：${series.data[index]}${unit}`);
    });
    return lines.join("\n");
  }
  spec.categories.forEach((category, index) => {
    const pairs = spec.series.map((series) => `${series.name} ${series.data[index]}${unit}`).join("，");
    lines.push(`- ${category}：${pairs}`);
  });
  return lines.join("\n");
}

function formatTimelineText(body: string): string | null {
  const spec = parseTimelineSpec(body);
  if (!spec) return null;
  const heading = [spec.title, spec.subtitle].filter(Boolean).join(" — ");
  const lines = heading ? [heading] : [];
  for (const item of spec.items) {
    const prefix = item.time ? `${item.time} ` : "";
    const badge = item.badge ? `（${item.badge}）` : "";
    const details = [item.description, ...item.points].filter(Boolean).join("；");
    lines.push(details ? `- ${prefix}${item.title}${badge}：${details}` : `- ${prefix}${item.title}${badge}`);
  }
  return lines.join("\n");
}

/**
 * 将回答中的 cards/chart/timeline 可视化块转为易读文本，并略过 choices 交互按钮 JSON。
 */
export function formatRichBlocksForCopy(markdown: string): string {
  if (!/^\s*(?:`{3,}|~{3,})\s*(?:cards|chart|echarts|tuantuan-chart|choices|options|timeline)\b/im.test(markdown)) {
    return markdown;
  }
  const lines = markdown.split("\n");
  const out: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const open = FENCE_OPEN.exec(lines[index]);
    if (!open || (open[2][0] === "`" && open[3].includes("`"))) {
      out.push(lines[index]);
      index += 1;
      continue;
    }
    const fenceChar = open[2][0];
    const fenceLen = open[2].length;
    const lang = (open[3].trim().split(/\s+/)[0] ?? "").toLowerCase();
    const closePattern = new RegExp(`^ {0,3}${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
    let closeIndex = index + 1;
    while (closeIndex < lines.length && !closePattern.test(lines[closeIndex])) closeIndex += 1;

    if (closeIndex >= lines.length) {
      out.push(lines[index]);
      index += 1;
      continue;
    }

    const body = lines.slice(index + 1, closeIndex).join("\n");
    let formatted: string | null = null;
    let dropBlock = false;
    if (lang === "cards") {
      formatted = formatCardsText(body);
    } else if (lang === "chart" || lang === "echarts" || lang === "tuantuan-chart") {
      formatted = formatChartText(body);
    } else if (lang === "timeline") {
      formatted = formatTimelineText(body);
    } else if (lang === "choices" || lang === "options") {
      dropBlock = parseChoicesSpec(body) !== null;
    }

    if (dropBlock) {
      index = closeIndex + 1;
      continue;
    }
    if (formatted !== null) {
      out.push(formatted);
      index = closeIndex + 1;
      continue;
    }

    out.push(...lines.slice(index, closeIndex + 1));
    index = closeIndex + 1;
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, (tail) => (markdown.endsWith("\n") ? "\n" : ""));
}
