import { expect, seedFirstRunDone, test, type Page } from "./test-fixtures";
import { defaultAgentSettings } from "../src/constants";

if (process.env.PROMPT_BAR_BASE_URL) test.use({ baseURL: process.env.PROMPT_BAR_BASE_URL });

test.use({ viewport: { width: 320, height: 640 }, hasTouch: true });

const attachment = { id: "prompt-bar-file", kind: "document", original_filename: "notes.txt", parse_status: "parsed" };

async function mockPromptBar(page: Page, baseURL: string | undefined) {
  await page.addInitScript(() => sessionStorage.setItem("tuantuan-auth-token", "prompt-bar-test"));
  const responses: Record<string, unknown> = {
    "/auth/me": { user: { id: 1, email: "prompt-bar@local.test", display_name: "测试用户", has_avatar: false } },
    "/system/database-status": { status: "ready", schema_version: 35, required_schema_version: 35 },
    "/library": { profile: { name: "", privacy_mode: "redacted" }, facts: [], sources: [], folders: [], collections: [] },
    "/agent/settings": defaultAgentSettings,
    "/agent/capabilities": {
      configured: true, active_model_provider: "openai_compatible", active_model_name: "mock-model-with-a-long-display-name",
      active_platform: "local", model_providers: ["openai_compatible"], platforms: ["local"], tools: [],
      web_research: { enabled: true, provider: "mock" }
    },
    "/agent/model-connections": { connections: [], profiles: [], default_profile_id: null },
    "/attachments/config": { storage: "local", vision_enabled: false, checks: [] },
    "/conversations": [{ id: 1, title: "资料测试", status: "active", summary: "", message_count: 0, task_status: "active", updated_at: "2026-11-02T08:00:00Z" }],
    "/chat/messages": [],
    "/agent/runs/current": { run: null },
    "/presentations": { jobs: [], next_cursor: null },
    "/document-reviews": { jobs: [] },
    "/extensions": { extensions: [], connections: [], execution: { available: false, reason: "测试" } },
    "/attachments": { ...attachment, parse_status: "pending" },
    [`/attachments/${attachment.id}/parse`]: attachment
  };
  const posts: string[] = [];
  await page.route(`${baseURL}/**`, route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/" || pathname.startsWith("/assets/") || /\.[a-z0-9]+$/i.test(pathname)) return route.continue();
    if (route.request().method() === "POST") posts.push(pathname);
    return pathname in responses ? route.fulfill({ json: responses[pathname] }) : route.fulfill({ status: 404, json: { detail: "Not Found" } });
  });

  return posts;
}

test("mobile home keeps shortcuts in one row and draft actions reachable", async ({ page, baseURL }) => {
  await mockPromptBar(page, baseURL);
  await seedFirstRunDone(page, "prompt-bar@local.test");
  await page.goto("/#/home");
  const home = page.getByRole("region", { name: "工作台" });
  const shortcuts = home.getByRole("group", { name: "创作快捷入口" }).getByRole("button");
  await expect(shortcuts).toHaveCount(5);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 640 });
    await expect(page.getByRole("button", { name: "记录", exact: true })).toHaveCSS("min-height", "44px");
    const boxes = await shortcuts.evaluateAll(items => items.map(item => {
      const { y, right, width, height } = item.getBoundingClientRect();
      return { y, right, width, height };
    }));
    for (const box of boxes) {
      expect(box.y).toBe(boxes[0].y);
      expect(box.right).toBeLessThanOrEqual(width);
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    for (const name of ["添加资料", "语音输入", "联网搜索", "发送"]) {
      const tool = home.getByRole("button", { name, exact: true });
      await expect(tool).toBeInViewport({ ratio: 1 });
      expect((await tool.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    }
  }
  const draft = home.getByRole("textbox", { name: "工作台草稿" });
  await draft.fill("保留首页草稿");
  await home.getByRole("button", { name: "做 PPT", exact: true }).tap();
  const cancel = home.getByRole("button", { name: "取消", exact: true });
  await expect(cancel).toBeInViewport({ ratio: 1 });
  expect((await cancel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await cancel.tap();
  await expect(draft).toHaveValue("保留首页草稿");
  await home.getByRole("button", { name: /^预览提示词：/ }).first().tap();
  const preview = page.getByRole("dialog");
  await expect(preview).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 640, height: 320 });
  await preview.getByRole("button", { name: "查看原图" }).tap();
  await preview.getByRole("button", { name: "退出大图" }).tap();
  await preview.getByRole("button", { name: "关闭预览" }).tap();
  await expect(draft).toHaveValue("保留首页草稿");
});

test("the mobile prompt bar opens real resource actions without losing a draft", async ({ page, baseURL }) => {
  const posts = await mockPromptBar(page, baseURL);
  await page.goto("/#/chat/1");
  const draft = page.getByRole("textbox", { name: "输入消息" });
  const trigger = page.getByRole("button", { name: "添加资料" });
  const voice = page.getByRole("button", { name: "语音输入" });
  const search = page.getByRole("button", { name: "联网搜索" });
  const send = page.getByRole("button", { name: "发送", exact: true });
  const model = page.getByRole("button", { name: /切换模型，当前/ });
  const panel = page.getByRole("menu", { name: "资料选项" });
  const upload = panel.getByRole("menuitem", { name: "上传文件" });
  await expect(trigger).toHaveText("");
  await expect(voice).toHaveText("");
  for (const width of [320, 512]) {
    await page.setViewportSize({ width, height: 640 });
    await expect(search.getByText("联网搜索", { exact: true })).toBeHidden();
    for (const tool of [trigger, voice, search]) {
      await expect(tool).toBeInViewport({ ratio: 1 });
      await expect(tool).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      const box = (await tool.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    const boxes = await Promise.all([trigger, voice, search, model, send].map(control => control.boundingBox()));
    const rowCenter = boxes[0]!.y + boxes[0]!.height / 2;
    for (const box of boxes) expect(box!.y + box!.height / 2).toBeCloseTo(rowCenter, 0);
    await expect(send).toBeInViewport({ ratio: 1 });
  }
  await page.setViewportSize({ width: 1024, height: 640 });
  await expect(search.getByText("联网搜索", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 640 });
  await draft.fill("保留这段草稿");
  await trigger.press("ArrowDown");
  await expect(panel).toBeInViewport({ ratio: 1 });
  await expect(trigger).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(upload).toBeFocused();
  if (process.env.PROMPT_BAR_SCREENSHOT) await page.screenshot({ path: process.env.PROMPT_BAR_SCREENSHOT });
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.tap();
  const [filechooser] = await Promise.all([page.waitForEvent("filechooser"), upload.tap()]);
  await filechooser.setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("example notes") });
  await expect(page.getByRole("button", { name: "预览 notes.txt" })).toBeVisible();
  await expect(draft).toHaveValue("保留这段草稿");
  await expect.poll(() => posts.filter(path => path !== "/chat/context/preview")).toEqual(["/attachments", `/attachments/${attachment.id}/parse`]);

  await trigger.tap();
  await panel.getByRole("menuitem", { name: "打开文件库" }).tap();
  await expect(page).toHaveURL(/#\/files$/);
  await page.goBack();
  await expect(draft).toHaveValue("保留这段草稿");
  await expect(panel).toBeHidden();
});
