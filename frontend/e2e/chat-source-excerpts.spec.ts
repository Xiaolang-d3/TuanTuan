import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, seedFirstRunDone, test } from "./test-fixtures";
import type { ChatMessage } from "../src/features/chat/types";

const email = "source-excerpts@local.test";
const createdAt = "2026-12-12T02:00:00Z";
const sources = [
  { title: "产品使用手册", url: "https://manual.example/guide", domain: "manual.example", snippet: "支持设置每日投喂计划。" },
  { title: "自动喂食器使用记录", url: "https://review.example/feeder", domain: "review.example", snippet: "断电时可使用备用电池。" },
];
const content = "> 仍待核实：终稿核验超时，具体售价仍待核实。\n\n```cards\n" + JSON.stringify({
  title: "来源摘录", layout: "sources", items: sources.map(source => ({
    title: source.title, sourceUrl: source.url, summary: source.snippet,
  })),
}) + "\n```";
const messages: ChatMessage[] = [
  { id: 11, role: "user", content: "帮我核对喂食器的功能和售价", created_at: createdAt },
  { id: 12, role: "assistant", content, created_at: createdAt, payload: { agent: {
    provider: "fixture", platform: "local", rounds: 2, status: "failed", stop_reason: "partial_result",
    error: { code: "web_evidence_incomplete", message: "终稿核验超时", retryable: false },
    events: [{ round: 1, tool_call_id: "search", tool_name: "search_public_web", status: "done", message: "找到公开资料", data: { sources } }],
  } } },
];

for (const [theme, width] of [["dark", 375], ["light", 1100]] as const) {
  test(`source excerpts open by keyboard at ${width}px in ${theme} theme`, async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    await page.setViewportSize({ width, height: 820 });
    await seedFirstRunDone(page, email);
    await page.addInitScript(value => {
      localStorage.setItem("tuantuan-theme", value);
      sessionStorage.setItem("tuantuan-auth-token", "source-excerpts-fixture");
    }, theme);
    const responses: Record<string, unknown> = {
      "/auth/me": { user: { id: 1, email, display_name: "验收用户", has_avatar: false } },
      "/system/database-status": { status: "ready", schema_version: 46, required_schema_version: 46 },
      "/conversations": [{ id: 1, title: "喂食器资料核对", status: "active", message_count: 2, task_status: "active", updated_at: createdAt }],
      "/chat/messages": messages,
      "/agent/runs/current": { run: null },
      "/agent/capabilities": { configured: true, active_model_name: "fixture-model", tools: [] },
      "/attachments/config": { storage: "local", vision_enabled: false, checks: [] },
      "/presentations": { jobs: [], next_cursor: null }, "/document-reviews": { jobs: [] },
    };
    await page.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (!["fetch", "xhr"].includes(request.resourceType())) return route.continue();
      const path = url.pathname.replace(/^\/api(?=\/)/, "");
      return route.fulfill({ status: path in responses ? 200 : 404, json: responses[path] ?? { detail: "Not found" } });
    });

    await page.goto("/#/chat/1");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const excerpts = page.getByRole("region", { name: "来源摘录" });
    const rows = excerpts.getByRole("listitem");
    await expect(rows).toHaveCount(2);
    const first = await rows.first().boundingBox();
    const second = await rows.last().boundingBox();
    expect(second!.y).toBeGreaterThanOrEqual(first!.y + first!.height);
    expect(second!.x + second!.width).toBeLessThanOrEqual(width);
    const target = rows.last().getByRole("button", { name: /自动喂食器使用记录/ });
    await target.press("Enter");
    const panel = page.getByRole("complementary", { name: "来源详情" });
    await expect(panel.getByRole("link", { name: sources[1].title })).toHaveAttribute("href", sources[1].url);
    const close = panel.getByRole("button", { name: "关闭来源详情" });
    await expect(close).toBeFocused();
    await close.press("Enter");
    await expect(target).toBeFocused();

    const output = resolve(import.meta.dirname, "../../output/playwright");
    await mkdir(output, { recursive: true });
    await excerpts.screenshot({ path: resolve(output, `chat-source-excerpts-${theme}-${width}.png`), animations: "disabled" });
  });
}
