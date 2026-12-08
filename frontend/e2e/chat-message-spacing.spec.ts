import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "./test-fixtures";

test("conversation messages use the available width without crowding mobile or source panels", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tuantuan-auth-token", "chat-spacing-e2e-token"));
  const source = { title: "示例参考资料", url: "https://example.com/reference", domain: "example.com" };
  const request = `帮我梳理资料，先总结重点，再指出还缺什么。\n\n${"请保留方案中的约束条件、依赖关系和验收标准。".repeat(26)}\n${"ProjectReference".repeat(5)}\n最后列出需要我确认的问题。`;
  const responses: Record<string, unknown> = {
    "/auth/me": { user: { id: 1, email: "reader@local.test", display_name: "测试读者", has_avatar: false } },
    "/system/database-status": { status: "ready", schema_version: 31, required_schema_version: 31 },
    "/conversations": [{ id: 1, title: "资料整理", status: "active", summary: "", message_count: 2, task_status: "active", updated_at: "2026-10-17T00:00:00Z" }],
    "/chat/messages": [
      { id: 1, role: "user", content: request, created_at: "2026-10-17T00:00:00Z" },
      { id: 2, role: "assistant", created_at: "2026-10-17T00:00:00Z",
        content: `## 资料重点\n\n${"这是一份用于验证对话排版的示例回答，包含资料要点、依据和需要继续确认的问题。".repeat(6)}\n\n## 还需补充\n\n- 项目背景与目标\n- 关键决策和验证结果\n\n[参考资料](${source.url})`,
        payload: { agent: { provider: "mock", platform: "local", status: "done", rounds: 1, events: [
          { round: 1, tool_call_id: "search-1", tool_name: "search_public_web", status: "done", message: "已检索", data: { sources: [source] } }
        ] } }
      }
    ],
    "/agent/runs/current": { run: null },
    "/agent/capabilities": { configured: true, active_model_name: "example-model", tools: [], web_research: { enabled: true, provider: "mock" } },
    "/attachments/config": { storage: "local", vision_enabled: false, checks: [] }
  };
  await page.route("http://127.0.0.1:4173/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/" || path.startsWith("/assets/") || /\.[a-z0-9]+$/i.test(path)) return route.continue();
    return path in responses ? route.fulfill({ json: responses[path] })
      : route.fulfill({ status: 404, json: { detail: `Unhandled spacing test route: ${path}` } });
  });
  await page.setViewportSize({ width: 1135, height: 770 });
  await page.goto("/#/chat/1");
  await expect(page.getByRole("heading", { name: "资料重点", exact: true })).toBeVisible();
  const userMessage = page.locator(".message.user");
  const bubble = userMessage.locator(".message-dialog");
  await expect(bubble).toBeVisible();
  expect(await bubble.textContent()).toBe(request);
  await expect(bubble).toHaveCSS("white-space", "pre-wrap");
  await expect(userMessage.getByText(/长请求|\d+\s*字|(?:展开|收起)完整请求/)).toHaveCount(0);
  await expect(userMessage.getByRole("button", { name: "复制消息" })).toBeAttached();
  await expect(userMessage.getByRole("button", { name: "编辑消息" })).toBeAttached();
  const assertSpacing = async (width: number, maxGutter: number) => {
    const thread = (await page.getByRole("log").boundingBox())!;
    const content = (await page.locator(".message.assistant").boundingBox())!;
    expect(content.x - thread.x).toBeGreaterThanOrEqual(12);
    expect(content.x - thread.x).toBeLessThanOrEqual(maxGutter);
    expect(thread.x + thread.width - content.x - content.width).toBeLessThanOrEqual(maxGutter + 16);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  };
  for (const width of [1135, 1440, 768, 390]) {
    await page.setViewportSize({ width, height: 770 });
    await expect.poll(() => page.getByRole("log").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await assertSpacing(width, width === 1440 ? 160 : 32);
    if (width === 1135) {
      await bubble.scrollIntoViewIfNeeded();
      const output = resolve("..", "..", "output", "chat-message-spacing");
      await mkdir(output, { recursive: true });
      await page.screenshot({ path: resolve(output, "conversation-1135.png"), fullPage: true });
    }
  }
  await page.setViewportSize({ width: 1135, height: 770 });
  await page.getByRole("button", { name: "查看全部 1 个来源", exact: true }).click();
  await expect(page.getByRole("complementary", { name: "来源详情" })).toBeVisible();
  await assertSpacing(1135, 32);
  await page.getByRole("button", { name: "关闭来源详情" }).click();

  const edit = userMessage.getByRole("button", { name: "编辑消息" });
  await edit.focus();
  await page.keyboard.press("Enter");
  const editor = page.getByRole("textbox", { name: "编辑消息" });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(request);
  await expect(editor).toHaveCSS("border-top-width", "0px");
  await expect(editor).toHaveCSS("box-shadow", "none");
  const editBox = page.locator(".message-edit-composer");
  await expect(editBox).toHaveCSS("border-top-width", "1px");
  const output = resolve("..", "..", "output", "chat-message-edit");
  await mkdir(output, { recursive: true });
  await editBox.scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(output, "edit-desktop.png") });

  await page.setViewportSize({ width: 390, height: 770 });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await expect(editor).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect.poll(() => page.getByRole("log").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await editBox.scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(output, "edit-mobile-dark.png") });
  await page.keyboard.press("Tab");
  await expect(editBox.getByRole("button", { name: "取消" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(bubble).toBeVisible();
});
