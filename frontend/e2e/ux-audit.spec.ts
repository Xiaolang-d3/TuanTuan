import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { tokenStorageKey } from "../src/features/auth/session";
import { expect, seedFirstRunDone, test, type Page } from "./test-fixtures";

const before = process.env.UX_AUDIT_PHASE === "before";
const evidence = process.env.UX_AUDIT_SCREENSHOTS;
const email = "audit@local.test";
const stamp = "2026-11-29T08:00:00Z";
const source = { id: 7, title: "项目方案.pdf", source_kind: "upload", original_filename: "项目方案.pdf", mime_type: "application/pdf", source_uri: "", privacy_mode: "redacted", enabled: true, parse_status: "ready", character_count: 120, file_available: false, created_at: stamp, updated_at: stamp };
const library = { profile: { name: "", privacy_mode: "redacted", knowledge_revision: 1 }, facts: [], folders: [], collections: [], sources: [source] };
const job = { id: "audit-job", kind: "task", display_title: "整理项目资料", status: "running", created_at: stamp };
const pending = { ...job, id: "audit-approval", display_title: "确认执行方案", status: "awaiting_confirmation" };
const workspace = {
  generated_at: stamp, conversations: { items: [], error: null },
  jobs: { running: [job], pending_confirmations: [pending] },
  weixin: { connected: false, unread_count: 0 }, changelog: { items: [], error: null }, skills: { items: [], error: null },
  library_recent: { items: [{ id: source.id, title: source.title, kind: "source", created_at: stamp }], error: null },
};
const replies: Record<string, unknown> = {
  "/auth/me": { user: { id: 1, email, display_name: "测试用户", has_avatar: false } },
  "/auth/config": { enabled: true, setup_required: false, registration_open: true },
  "/system/database-status": { status: "ready", schema_version: 31, required_schema_version: 31 },
  "/home/workspace": workspace,
  "/home/feed": { news: [], repositories: { day: [], week: [] }, updates: [], practices: [], sources: [], preferences: { topics: ["AI"], repositories: [] }, item_states: {}, bookmarks: [], refreshing: false, last_synced_at: null },
  "/task-center": { items: [pending, job].map(item => ({ ...item, kind: "background_job", title: item.display_title, updated_at: stamp, source: null, notification_key: item.id })), has_more: false },
  "/library": library,
  "/library/sources": library.sources,
  "/library/sources/7": { ...source, content: "项目方案：用于界面验证的合成资料。", redacted_content: "用于界面验证的合成资料。", metadata: {} },
  "/conversations": [], "/chat/messages": [], "/agent/runs/current": { run: null }, "/agent/model-connections": { connections: [], profiles: [] },
  "/agent/capabilities": { configured: true, model_providers: [], tools: [], web_research: { enabled: false } },
};

async function mockAudit(page: Page, overrides: Record<string, unknown> = {}) {
  await seedFirstRunDone(page, email);
  await page.addInitScript((key) => {
    sessionStorage.setItem(key, "ux-audit-token");
    localStorage.setItem("tuantuan-theme", "light");
  }, tokenStorageKey);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.route("http://127.0.0.1:4173/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/chat-assets/")) return route.fulfill({ contentType: "image/webp", body: await readFile(resolve("e2e/fixtures/studio-purple.webp")) });
    if (path === "/" || ["script", "stylesheet", "image", "font"].includes(request.resourceType())) return route.continue();
    if (path in overrides) return route.fulfill({ json: overrides[path] });
    if (path in replies) return route.fulfill({ json: replies[path] });
    if (path === "/library/sources/8/file" || path === "/image-studio/works/audit-image/thumbnail") {
      return route.fulfill({ contentType: "image/webp", body: await readFile(resolve("e2e/fixtures/studio-purple.webp")) });
    }
    return route.fulfill({ status: 404, json: { detail: `Unhandled audit test route: ${path}` } });
  });
}

async function capture(page: Page, name: string) {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: resolve(evidence, `${name}-${before ? "before" : "after"}.png`), animations: "disabled" });
}

test("homepage task opens the task center and selects the matching job", async ({ page }) => {
  await mockAudit(page);
  await page.goto("/#/");
  const tasks = page.getByRole("region", { name: "进行中任务" });
  const task = tasks.getByText(job.display_title, { exact: true });
  await expect(task).toBeVisible();
  await task.click();
  if (before) {
    await expect(page.getByRole("heading", { name: "扩展中心" })).toBeVisible();
  } else {
    const dialog = page.getByRole("dialog", { name: "任务中心" });
    const selected = dialog.getByRole("listitem").filter({ hasText: job.display_title });
    await expect(selected).toHaveAttribute("aria-current", "true");
    await expect(selected).toBeFocused();
  }
  await capture(page, "01-home-task");
});

test("homepage pending job reaches explicit confirmation for the selected task", async ({ page }) => {
  const path = `/jobs/${pending.id}`;
  const approval = { id: pending.id, kind: "presentation", request: { topic: pending.display_title }, status: "waiting_user", revision: 3, stage_id: "review-plan", prompt: "确认执行这份方案？", answer_schema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] }, cancel_requested: false };
  await mockAudit(page, {
    "/execution/status": { available: true, code: "ready", reason: "" },
    "/jobs": { jobs: [] },
    [path]: approval,
    [`${path}/events`]: { events: [] },
    [`${path}/artifacts`]: { artifacts: [] },
  });
  const confirmations: unknown[] = [];
  await page.route(`**${path}/confirm`, async route => {
    confirmations.push(route.request().postDataJSON());
    await route.fulfill({ json: { ...approval, status: "queued", revision: 4 } });
  });
  await page.goto("/#/home");
  await page.getByText(pending.display_title, { exact: true }).click();
  if (before) {
    await expect(page.getByRole("heading", { name: "扩展中心" })).toBeVisible();
    return;
  }
  const dialog = page.getByRole("dialog", { name: "任务中心" });
  await dialog.getByRole("button", { name: `处理确认：${pending.display_title}` }).click();
  await expect(page).toHaveURL(/#\/settings\/extensions\?job=audit-approval$/);
  await expect(page.getByText(approval.prompt)).toBeVisible();
  expect(confirmations).toEqual([]);
  await capture(page, "01b-home-task-confirmation");
  await page.getByRole("button", { name: "确认继续", exact: true }).click();
  await expect.poll(() => confirmations).toEqual([{ stage_id: "review-plan", revision: 3, answer: { approved: true } }]);
});

test("homepage recent file opens that file's quick preview", async ({ page }) => {
  await mockAudit(page);
  await page.goto("/#/");
  const recent = page.getByRole("region", { name: "资料库最近" });
  await recent.getByText(source.title, { exact: true }).click();
  await expect(page.getByRole("table", { name: "文件列表" })).toBeVisible();
  const preview = page.getByRole("complementary", { name: "文件快速预览" });
  if (before) {
    await expect(preview).toHaveCount(0);
  } else {
    await expect(preview.getByRole("heading", { name: source.title, exact: true })).toBeVisible();
  }
  await capture(page, "02-home-recent-file");
});

test("audit #3 library filter and preview hints reflect the active view", async ({ page }) => {
  const image = { ...source, id: 8, title: "活动海报.webp", original_filename: "活动海报.webp", mime_type: "image/webp", character_count: 0, enabled: false, file_available: true, folder_id: 3, text_parse_status: "not_required" };
  const pdf = { ...source, folder_id: 3 };
  const sources = [pdf, image];
  await mockAudit(page, {
    "/library": { ...library, folders: [{ id: 3, name: "项目资料" }], sources },
    "/library/sources": sources,
  });
  await page.goto("/#/files");
  const more = page.getByRole("button", { name: "文件更多选项" });
  await more.click();
  await page.getByRole("button", { name: "搜索与筛选", exact: true }).click();
  const directory = page.getByRole("combobox", { name: "筛选目录" });
  await directory.selectOption("3");
  const types = page.getByRole("navigation", { name: before ? "文件类型" : "我的文件类型" });
  await types.getByRole("button", { name: "图像", exact: true }).click();
  const tile = page.getByRole("button", { name: `预览 ${image.title}` });
  await expect(tile.getByRole("img")).toBeVisible();
  await expect(page.getByRole("table", { name: "文件列表" })).toHaveCount(0);
  const clear = page.getByRole("button", { name: "清除筛选", exact: true });
  await expect(clear).toBeVisible();
  await expect(page.getByRole("navigation", { name: "文件路径" }).getByRole("button", { name: before ? "全部文件" : "所有目录", exact: true })).toBeVisible();
  await expect(page.getByText(before ? "单击预览 · 双击完整打开" : "单击图片打开大图", { exact: true })).toBeVisible();
  await capture(page, "03-library-filter-preview");
  await clear.click();
  await expect(directory).toHaveValue(before ? "all" : "3");
  await expect(types.getByRole("button", { name: before ? "图像" : "全部", exact: true })).toHaveAttribute("aria-current", "page");
  if (!before) {
    await expect(page.getByRole("table", { name: "文件列表" })).toBeVisible();
    await expect(page.getByText(/单击文件行快速预览 · 双击完整打开/)).toBeVisible();
  }
});

test("audit #4 feed uses the card bookmark action without a duplicate menu item", async ({ page }) => {
  const article = { id: "audit-article", title: "模型新增上下文缓存", summary: "新版接口支持复用已处理的上下文。", url: "https://example.test/model-release", source: "演示发布源", published_at: stamp, category: "release", tags: ["AI"], image_url: null };
  await mockAudit(page, { "/home/feed": { ...(replies["/home/feed"] as object), news: [article], last_synced_at: stamp } });
  await page.goto("/#/home");
  const bookmark = page.getByRole("button", { name: `收藏：${article.title}`, exact: true });
  await expect(bookmark).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: `更多：${article.title}`, exact: true }).press("ArrowDown");
  const menu = page.getByRole("menu", { name: `更多操作：${article.title}` });
  await expect(menu.getByRole("menuitem", { name: "存入文件库", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "收藏", exact: true })).toHaveCount(before ? 1 : 0);
  await capture(page, "04-feed-bookmark");
});

test("audit #5 works cards use a single action to open each work", async ({ page }) => {
  const filename = "活动方案.pptx";
  await mockAudit(page, {
    "/image-studio/works": { items: [{ id: "audit-image", created_at: stamp, asset: { id: "audit-asset", kind: "image", original_filename: "活动海报.webp", width: 740, height: 480 } }] },
    "/image-studio/history": { items: [], has_more: false },
    "/works/final": { items: [{ id: "audit-ppt", kind: "presentation", filename, media_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation", created_at: stamp, size: 18 }] },
    "/creation-records": { items: [], has_more: false },
  });
  await page.goto("/#/works");
  const gallery = page.getByRole("region", { name: "我的作品" });
  await expect(gallery.locator("img")).toBeVisible();
  await gallery.getByRole("button", { name: "演示文稿", exact: true }).click();
  const open = page.getByRole("button", { name: `打开 ${filename}`, exact: true });
  const card = gallery.getByRole("article").filter({ has: open });
  await expect(card.getByRole("button")).toHaveCount(before ? 2 : 1);
  await expect(card.getByRole("button", { name: "查看作品", exact: true })).toHaveCount(before ? 1 : 0);
  await capture(page, "05-works-actions");
  await open.press("Enter");
  await expect(page.getByRole("dialog", { name: "作品详情" }).getByRole("heading", { name: filename })).toBeVisible();
});

test("audit #6 unconfigured image model offers one settings entry", async ({ page }) => {
  await mockAudit(page, {
    "/image-studio/history": { items: [], has_more: false },
    "/image-studio/options": { default_profile_id: null, models: [] },
    "/agent/model-selection/preview": { eligible: false, selection: null, candidates: [], reason_code: "not_configured" },
  });
  await page.goto("/#/images");
  const workspace = page.getByRole("region", { name: "图片创作工作台" });
  const guide = workspace.getByRole("region", { name: "尚未配置模型" });
  const settings = guide.getByRole("button", { name: "配置图片模型", exact: true });
  await expect(settings).toBeVisible();
  await expect(guide.getByText("团团暂不提供免费图片模型，请配置自己的模型服务后开始创作。", { exact: true })).toBeVisible();
  const model = workspace.getByRole("combobox", { name: "图片模型", exact: true });
  if (before) await expect(model).toBeDisabled();
  else await expect(model).toHaveCount(0);
  await expect(workspace.getByRole("button", { name: "设置图片模型", exact: true })).toHaveCount(before ? 1 : 0);
  await expect(workspace.getByRole("button", { name: "生成图片", exact: true })).toBeDisabled();
  await capture(page, "06-unconfigured-image-model");
  await settings.click();
  await expect(page).toHaveURL(/#\/settings\/model\?purpose=image$/);
});

test("audit #7 tasks and notifications share one workspace entry", async ({ page }) => {
  await mockAudit(page);
  await page.goto("/#/home");
  const tools = page.getByRole("group", { name: "工作区工具" });
  const tasks = tools.getByRole("button", { name: "任务中心", exact: true });
  const notifications = tools.getByRole("button", { name: "通知", exact: true });
  await expect(tasks).toBeVisible();
  await expect(notifications).toHaveCount(before ? 1 : 0);
  await capture(page, "07-task-notifications");
  if (before) await notifications.click();
  else {
    await tasks.click();
    await page.getByRole("dialog", { name: "任务中心" }).getByRole("button", { name: "通知", exact: true }).click();
  }
  await expect(page.getByRole("dialog", { name: "通知" }).getByText(pending.display_title, { exact: true })).toBeVisible();
});

test("audit #8 library has one navigation entry and old links resolve", async ({ page }) => {
  await mockAudit(page);
  await page.goto("/#/settings");
  const works = page.getByRole("link", { name: "我的作品", exact: true });
  await expect(works).toBeVisible();
  await expect(page.getByRole("link", { name: "资源库", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "知识库", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /模型设置/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /文件库管理/ })).toHaveCount(before ? 1 : 0);
  await capture(page, "08-library-entry");
  await page.goto("/#/settings/library");
  await expect(page.getByRole("table", { name: "文件列表" }).getByText(source.title, { exact: true })).toBeVisible();
  if (!before) await expect(page).toHaveURL(/#\/files$/);
});

test("audit #9 saving a generated image only submits the selected image", async ({ page }) => {
  const asset = { id: "d".repeat(32), origin: "generated", kind: "image", original_filename: "活动海报.webp", parse_status: "parsed", content_type: "image/webp", width: 740, height: 480 };
  const selector = `asset:${asset.id}`;
  await mockAudit(page, {
    "/conversations": [{ id: 9, title: "图片创作验收", status: "active", summary: "", message_count: 2, task_status: "active", updated_at: stamp }],
    "/chat/messages": [
      { id: 91, role: "user", content: "帮我生成一张活动海报。", created_at: stamp },
      { id: 92, role: "assistant", content: "活动海报已生成。", created_at: stamp, payload: { agent: { provider: "ui-fixture", platform: "local", status: "done", rounds: 1, events: [], assets: [asset] } } },
    ],
    "/chat/messages/92/artifacts": { message_id: 92, snapshot: "audit-image-snapshot", incomplete: false, folders: [{ id: 3, name: "项目资料" }], artifacts: [
      { selector: "answer", kind: "answer", filename: "回答.md", mime_type: "text/markdown", content: "活动海报已生成。", can_index: true },
      { selector, kind: "image", asset, filename: asset.original_filename, mime_type: "image/webp", can_index: false },
    ] },
  });
  const saves: unknown[] = [];
  await page.route("**/chat/messages/92/save-to-library", async route => {
    saves.push(route.request().postDataJSON());
    await route.fulfill({ json: { source: { id: 30 }, reused: false } });
  });
  await page.goto("/#/chat/9");
  const image = page.getByRole("button", { name: `预览 ${asset.original_filename}`, exact: true });
  await expect(image.locator("img")).toBeVisible();
  await image.hover();
  await page.getByLabel("保存图片", { exact: true }).click();
  await page.getByRole("button", { name: "保存到文件库", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: before ? "聊天成果" : "保存图片到文件库", exact: true });
  await expect(dialog.getByRole("textbox", { name: "文件名" })).toHaveValue(asset.original_filename);
  await expect(dialog.getByRole("combobox", { name: "选择成果" })).toHaveCount(before ? 1 : 0);
  await expect(dialog.getByRole("button", { name: "下载原图", exact: true })).toBeEnabled();
  await expect(dialog.getByRole("img", { name: "生成图片" })).toBeVisible();
  await dialog.getByRole("combobox", { name: "文件夹" }).selectOption("3");
  expect(saves).toEqual([]);
  await capture(page, "09-save-generated-image");
  await dialog.getByRole("button", { name: "确认保存", exact: true }).click();
  await expect(dialog.getByText("已保存到文件库", { exact: true })).toBeVisible();
  expect(saves).toEqual([{ selector, snapshot: "audit-image-snapshot", filename: asset.original_filename, folder_id: 3, enabled: false }]);
});
