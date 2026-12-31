import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test, type Page } from "./test-fixtures";
import { defaultAgentSettings } from "../src/constants";

const conversation = {
  id: 1,
  title: "资料研究",
  status: "active",
  summary: "",
  message_count: 0,
  task_status: "active",
  updated_at: "2026-09-22T08:00:00Z",
  last_message_at: "2026-09-22T08:00:00Z"
};

const anotherConversation = { ...conversation, id: 2, title: "新对话" };

async function mockCurrentProduct(page: Page) {
  const conversations = [conversation];
  await page.addInitScript(() => {
    window.sessionStorage.setItem("tuantuan-auth-token", "e2e-token");
    window.localStorage.setItem("tuantuan-first-run:e2e@local.test", "done");
  });
  await page.route("http://127.0.0.1:4173/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/" || path.startsWith("/assets/") || /\.[a-z0-9]+$/i.test(path)) {
      return route.continue();
    }
    if (path === "/auth/me") {
      return route.fulfill({ json: { user: { id: 1, email: "e2e@local.test", display_name: "测试用户", has_avatar: false } } });
    }
    if (path === "/system/database-status") {
      return route.fulfill({ json: { status: "ready", schema_version: 25, required_schema_version: 25 } });
    }
    if (path === "/home/feed") return route.fulfill({ json: {
      news: [], repositories: { day: [], week: [] }, updates: [], practices: [], sources: [],
      preferences: { topics: ["AI", "Agent", "MCP"], repositories: [] }, item_states: {}, bookmarks: [],
      refreshing: false, last_synced_at: null
    } });
    if (path === "/home/workspace") return route.fulfill({ json: {
      generated_at: "2026-09-22T08:00:00Z", weixin: { connected: false, unread_count: 0 },
      conversations: { items: [], error: null }, jobs: { running: [], pending_confirmations: [] },
      changelog: { items: [], error: null }, skills: { items: [], error: null }, library_recent: { items: [], error: null }
    } });
    if (path === "/creation-records") {
      const records = [
        { kind: "chat", id: "1", title: conversation.title, updated_at: conversation.updated_at, conversation_id: 1, status: "active" },
        { kind: "image", id: "previous-image", title: "海边海报", updated_at: conversation.updated_at, conversation_id: 1, status: "uncertain", thumbnail_asset_id: null },
        { kind: "image", id: "finished-image", title: "森林插画", updated_at: conversation.updated_at, conversation_id: 1, status: "done", thumbnail_asset_id: "preview-1" },
        { kind: "presentation", id: "ppt-1", title: "项目路演.pptx", updated_at: conversation.updated_at, conversation_id: 1, status: "succeeded", thumbnail_asset_id: null },
      ];
      const kind = url.searchParams.get("kind");
      return route.fulfill({ json: { items: records.filter(record => !kind || record.kind === kind), has_more: false } });
    }
    if (path === "/chat-assets/preview-1/thumbnail") return route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="72" viewBox="0 0 96 72"><rect width="96" height="72" fill="#e3ecd9"/><path d="M0 72 26 23l22 49M28 72l33-62 35 62" fill="#38724b"/><circle cx="80" cy="18" r="9" fill="#eac77a"/></svg>',
    });
    if (path === "/image-studio/tasks/previous-image") return route.fulfill({ json: {
      id: "previous-image", conversation_id: 1, prompt: "海边海报", status: "uncertain", profile_id: null,
      model_name: "mock-model", size: "auto", created_at: conversation.updated_at, error: "", assets: []
    } });
    if (path === "/library") return route.fulfill({ json: {
      profile: { name: "读者", privacy_mode: "redacted", knowledge_revision: 1 },
      facts: [{ id: 1, category: "knowledge", statement: "每周整理一次阅读笔记", status: "pending" }],
      sources: [{ id: 7, title: "读书笔记", source_kind: "paste", original_filename: "", mime_type: "text/plain", source_uri: "", privacy_mode: "redacted", enabled: true, parse_status: "ready", character_count: 120, file_available: false, created_at: "2026-09-22T08:00:00Z", updated_at: "2026-09-22T08:00:00Z" }]
    } });
    if (path === "/image-studio/options") return route.fulfill({ json: { default_profile_id: null, models: [] } });
    if (path === "/image-studio/history") return route.fulfill({ json: { items: [], has_more: false } });
    if (path === "/image-studio/works") return route.fulfill({ json: { items: [] } });
    if (path === "/conversations") {
      if (route.request().method() === "POST") {
        conversations.push(anotherConversation);
        return route.fulfill({ json: anotherConversation });
      }
      return route.fulfill({ json: conversations });
    }
    if (path === "/chat/messages") return route.fulfill({ json: [] });
    if (path === "/presentations") return route.fulfill({ json: { jobs: [], next_cursor: null } });
    if (path === "/document-reviews") return route.fulfill({ json: { jobs: [] } });
    if (path === "/agent/runs/current") return route.fulfill({ json: { run: null } });
    if (path === "/agent/capabilities") {
      return route.fulfill({
        json: {
          configured: true,
          active_model_provider: "openai_compatible",
          active_model_name: "mock-model",
          active_platform: "local",
          model_providers: ["openai_compatible"],
          platforms: ["local"],
          tools: ["get_library_context", "search_library", "search_public_web", "ask_user", "propose_library_knowledge"],
          web_research: { enabled: true, provider: "mock" }
        }
      });
    }
    if (path === "/attachments/config") {
      return route.fulfill({
        json: {
          storage: "local",
          vision_enabled: false,
          vision_ready: false,
          vision_url_ttl_seconds: 900,
          requires_public_endpoint: false,
          checks: []
        }
      });
    }
    return route.fulfill({ status: 404, json: { detail: `Unhandled E2E route: ${path}` } });
  });
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-09-22T08:00:00Z"));
  await mockCurrentProduct(page);
});

const imageSkillPreview = {
  eligible: true, comparison_key: "skills-image", requires_confirmation: false,
  selection: { profile_id: "skill-image", model_name: "Fixture Image", service_name: "Fixture", reason: "default", sizes: ["1024x1024"] },
  candidates: [{ profile_id: "skill-image", model_name: "Fixture Image", service_name: "Fixture", eligible: true }],
};

async function mockSkillCenter(page: Page) {
  const builtin = { kind: "skill", source: "builtin", enabled: true, permissions: [], status: "installed", user_invocable: true };
  await page.route("http://127.0.0.1:4173/extensions", route => route.fulfill({ json: {
    extensions: [
      { ...builtin, id: "ppt-master", name: "PPT Master", description: "根据主题或资料制作演示文稿，通过后台任务交付可编辑 PPTX。" },
      { ...builtin, id: "imagegen", name: "生图与改图", description: "生成新图、参考一张图生成新图，或修改一张原图。图片就绪后检查主体、构图和画面文字。" },
    ],
    connections: [], execution: { available: false, reason: "缺少隔离运行环境", adapter: "quick-ppt" },
  } }));
  await page.route("http://127.0.0.1:4173/agent/model-selection/preview", route => route.fulfill({ json: imageSkillPreview }));
  const writes: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin === "http://127.0.0.1:4173" && request.method() === "POST" && url.pathname !== "/agent/model-selection/preview") writes.push(url.pathname);
  });
  return writes;
}

test("skills center preselects the image skill in a new chat without starting a task", async ({ page }, testInfo) => {
  const writes = await mockSkillCenter(page);
  await page.addInitScript(() => localStorage.setItem("tuantuan-theme", "dark"));
  await page.goto("/#/home");
  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  const entry = nav.getByRole("link", { name: "技能中心" });
  await entry.click();
  await expect(page).toHaveURL(/#\/skills$/);
  await expect(entry).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "技能中心" })).toBeVisible();
  const unavailable = page.getByRole("article", { name: "PPT Master" });
  await expect(unavailable.getByText("缺少隔离运行环境")).toBeVisible();
  await expect(unavailable.getByRole("button", { name: "在新对话中选择" })).toBeDisabled();
  expect(writes).toEqual([]);

  await expect(page.getByRole("article", { name: "图片生成" })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("skills-center-desktop.png"), animations: "disabled" });
  const action = page.getByRole("article", { name: "生图与改图" }).getByRole("button", { name: "在新对话中选择" });
  await action.focus();
  await action.press("Enter");
  await expect(page).toHaveURL(/#\/chat\/2$/);
  await expect(page.getByRole("status", { name: "当前技能：生图与改图" })).toBeVisible();
  expect(writes).toEqual(["/conversations"]);
});

test("skills center opens existing agent settings without writing or starting a task", async ({ page }, testInfo) => {
  await mockSkillCenter(page);
  await page.route("**/agent/settings", route => route.fulfill({ json: {
    model_name: "mock-model", model_base_url: "https://fixture.test/v1", default_kernel: "tuantuan",
    api_key_configured: true, config_revision: 1, credential_status: "saved_unverified",
  } }));
  await page.route("**/agent/kernels", route => route.fulfill({ json: { default_kernel: "tuantuan", choices: [
    { id: "tuantuan", name: "团团内核", available: true, reason: "" },
    { id: "dsh", name: "DeepSeek Harness", available: false, reason: "当前环境不可用" },
  ] } }));
  const writes: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (!["GET", "HEAD"].includes(request.method()) && path !== "/agent/model-selection/preview") writes.push(path);
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/skills");
  await page.getByRole("button", { name: "智能体设置", exact: true }).click();
  await expect(page).toHaveURL(/#\/settings\/agent$/);
  const kernel = page.getByRole("combobox", { name: "新对话默认内核" });
  await expect(kernel).toHaveValue("tuantuan");
  await expect(kernel.getByRole("option", { name: /DeepSeek Harness/ })).toHaveCount(0);
  const screenshot = testInfo.outputPath("agent-settings.png");
  await page.screenshot({ path: screenshot, animations: "disabled" });
  await testInfo.attach("智能体设置", { path: screenshot, contentType: "image/png" });
  expect(writes).toEqual([]);
});

test("skills center lists one image skill on mobile and Works still opens the image draft", async ({ page }, testInfo) => {
  const writes = await mockSkillCenter(page);
  await page.setViewportSize({ width: 390, height: 820 });
  await page.goto("/#/images");
  await page.getByRole("textbox", { name: "画面描述" }).fill("尚未提交的图片草稿");
  const mobileNav = page.getByRole("navigation", { name: "移动端主导航" });
  await mobileNav.getByRole("link", { name: "技能中心" }).click();
  await expect(page).toHaveURL(/#\/skills$/);
  await expect(mobileNav.getByRole("link", { name: "技能中心" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "技能中心" })).toBeVisible();
  await expect(page.getByRole("article", { name: "生图与改图" })).toHaveCount(1);
  await expect(page.getByRole("article", { name: "图片生成" })).toHaveCount(0);
  await expect(page.getByRole("article", { name: "生图与改图" }).getByRole("button", { name: "在新对话中选择" })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("skills-center-mobile.png"), animations: "disabled" });
  await mobileNav.getByRole("link", { name: "我的作品" }).click();
  await expect(page.locator(".works-search-box input")).toBeVisible();
  await expect(page.locator(".works-kbd")).toBeHidden();
  await page.getByRole("button", { name: "去图片创作" }).click();
  await expect(page).toHaveURL(/#\/images$/);
  await expect(page.getByRole("textbox", { name: "画面描述" })).toHaveValue("尚未提交的图片草稿");
  expect(writes).toEqual([]);
});

test("sidebar highlights account and settings independently", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 770 });
  await page.goto("/#/chat/1");
  const sidebar = page.locator("aside.sidebar");
  const avatar = sidebar.getByRole("button", { name: "账号菜单" });
  const settings = sidebar.locator(".sidebar-footer-settings");
  await avatar.click();
  await expect(avatar).toHaveAttribute("aria-expanded", "true");
  await expect(page).toHaveURL(/#\/chat\/1$/);
  await expect(settings).not.toHaveAttribute("aria-current");

  await page.getByRole("menuitem", { name: "账号与安全" }).click();
  await expect(page).toHaveURL(/#\/settings\/account$/);
  await expect(avatar).toHaveClass("sidebar-identity active");
  await expect(settings).not.toHaveAttribute("aria-current");
  await page.mouse.move(400, 110);
  await sidebar.screenshot({ path: resolve("..", "output", "playwright", "sidebar-account-selected.png"), animations: "disabled" });

  await settings.click();
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(settings).toHaveAttribute("aria-current", "page");
  await expect(avatar).toHaveClass("sidebar-identity");
  await page.mouse.move(400, 110);
  await sidebar.screenshot({ path: resolve("..", "output", "playwright", "sidebar-settings-selected.png"), animations: "disabled" });
});

for (const theme of ["light", "dark"] as const) {
  test(`sidebar account and logo control remain reachable in ${theme}`, async ({ page }, testInfo) => {
    await page.addInitScript(value => localStorage.setItem("tuantuan-theme", value), theme);
    await page.setViewportSize({ width: 874, height: 770 });
    await page.goto("/#/chat/1");
    const sidebar = page.locator("aside.sidebar");
    const logo = sidebar.locator(".brand-mark-image");
    await expect(logo).toHaveAttribute("src", "/tuantuan-mark.svg");
    await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    const account = page.getByRole("button", { name: "账号菜单", exact: true });
    const evidenceDir = resolve("..", "..", "output", "sidebar-navigation");
    await mkdir(evidenceDir, { recursive: true });

    for (const width of [874, 1280]) {
      await page.setViewportSize({ width, height: 770 });
      for (const collapsed of [false, true]) {
        const toggle = page.getByRole("button", { name: collapsed ? "展开侧边栏" : "收起侧边栏", exact: true });
        await expect(toggle).toHaveAttribute("aria-expanded", String(!collapsed));
        await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(collapsed ? 72 : 176);
        const themeShortcut = sidebar.getByRole("button", { name: /点击切换到/ });
        await expect(themeShortcut).toBeInViewport();
        const [sideBox, identityBox, accountBox, themeBox, toggleBox, brandBox] = await Promise.all([
          sidebar.boundingBox(), sidebar.locator(".sidebar-identity-slot").boundingBox(),
          account.boundingBox(), themeShortcut.boundingBox(), toggle.boundingBox(), sidebar.locator(".brand").boundingBox()
        ]);
        expect(identityBox!.y + identityBox!.height).toBeGreaterThan(sideBox!.y + sideBox!.height - 24);
        expect(accountBox!.y).toBeGreaterThanOrEqual(identityBox!.y);
        expect(accountBox!.y + accountBox!.height).toBeLessThanOrEqual(identityBox!.y + identityBox!.height);
        expect(themeBox!.y + themeBox!.height).toBeLessThanOrEqual(identityBox!.y + identityBox!.height);
        if (collapsed) {
          expect(themeBox!.y).toBeGreaterThanOrEqual(accountBox!.y + accountBox!.height);
          expect(themeBox!.x + themeBox!.width / 2).toBeCloseTo(accountBox!.x + accountBox!.width / 2, 0);
        } else {
          expect(themeBox!.x).toBeGreaterThanOrEqual(accountBox!.x + accountBox!.width);
          expect(themeBox!.y + themeBox!.height / 2).toBeCloseTo(accountBox!.y + accountBox!.height / 2, 0);
        }
        expect(accountBox!.x).toBeGreaterThanOrEqual(sideBox!.x + 8);
        expect(accountBox!.x + accountBox!.width).toBeLessThan(sideBox!.x + sideBox!.width);
        expect(toggleBox!.y).toBeGreaterThanOrEqual(brandBox!.y);
        expect(toggleBox!.y + toggleBox!.height).toBeLessThanOrEqual(brandBox!.y + brandBox!.height);
        expect(toggleBox!.x + toggleBox!.width).toBeLessThanOrEqual(brandBox!.x + brandBox!.width);
        if (collapsed) {
          await expect(sidebar.getByRole("button", { name: "返回首页", exact: true })).toBeHidden();
          expect(toggleBox!.width).toBe(40);
          expect(toggleBox!.height).toBe(40);
          expect(Math.abs(toggleBox!.x + toggleBox!.width / 2 - sideBox!.x - sideBox!.width / 2)).toBeLessThanOrEqual(1);
          expect(toggleBox!.y).toBeCloseTo(brandBox!.y, 0);
          const logo = toggle.locator(".sidebar-toggle-logo");
          const icon = toggle.locator(".sidebar-toggle-icon");
          await account.focus();
          await page.mouse.move(width - 4, 766);
          await expect(logo).toHaveCSS("opacity", "1");
          await expect(icon).toHaveCSS("opacity", "0");
          await expect(logo.locator("img")).toBeVisible();
          expect(await logo.locator("img").evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
          await toggle.hover();
          await expect(logo).toHaveCSS("opacity", "0");
          await expect(icon).toHaveCSS("opacity", "1");
          await page.mouse.move(width - 4, 766);
          await expect(logo).toHaveCSS("opacity", "1");
          await expect(icon).toHaveCSS("opacity", "0");
          await page.keyboard.press("Tab");
          await toggle.focus();
          await expect(toggle).toBeFocused();
          await expect(logo).toHaveCSS("opacity", "0");
          await expect(icon).toHaveCSS("opacity", "1");
        } else {
          const home = sidebar.getByRole("button", { name: "返回首页", exact: true });
          await expect(home).toBeVisible();
          const homeBox = (await home.boundingBox())!;
          expect(toggleBox!.x).toBeGreaterThanOrEqual(homeBox.x + homeBox.width);
          expect(toggleBox!.x + toggleBox!.width / 2).toBeGreaterThan(brandBox!.x + brandBox!.width / 2);
          expect(toggleBox!.y + toggleBox!.height / 2).toBeCloseTo(homeBox.y + homeBox.height / 2, 0);
          await expect(toggle.locator(".sidebar-toggle-icon")).toHaveCSS("opacity", "1");
        }

        await account.click();
        const menu = page.getByRole("menu", { name: "账号菜单" });
        await expect(menu).toBeVisible();
        await expect(menu.getByRole("menuitem")).toHaveText(["我的文件", "账号与安全", "退出登录"]);
        if (width === 1280 && !collapsed) {
          await menu.screenshot({ path: testInfo.outputPath(`sidebar-account-menu-${theme}.png`), animations: "disabled" });
        }
        const menuBox = (await menu.boundingBox())!;
        expect(menuBox.x).toBeGreaterThanOrEqual(0);
        expect(menuBox.y).toBeGreaterThanOrEqual(0);
        expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(width);
        await menu.press("Escape");
        await expect(account).toBeFocused();
        await page.screenshot({ path: resolve(evidenceDir, `sidebar-${width}-${collapsed ? "collapsed" : "expanded"}-${theme}.png`), animations: "disabled" });
        await toggle.click();
        await expect(page.getByRole("button", { name: collapsed ? "收起侧边栏" : "展开侧边栏", exact: true }))
          .toHaveAttribute("aria-expanded", String(collapsed));
      }
    }
    await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
    await expect(sidebar).toHaveClass(/collapsed/);
    await page.setViewportSize({ width: 390, height: 770 });
    await expect(page.getByRole("button", { name: "展开侧边栏", exact: true })).toBeHidden();
    const mobileHome = sidebar.getByRole("button", { name: "返回首页", exact: true });
    await expect(mobileHome).toBeInViewport();
    await mobileHome.click();
    await expect(page).toHaveURL(/#\/home$/);
  });
}

test("workbench records open in a compact popover and open image results read-only", async ({ page }, testInfo) => {
  const writes: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET" && path !== "/agent/model-selection/preview") writes.push(path);
  });
  await page.goto("/#/home");
  const workbench = page.getByRole("region", { name: "工作台", exact: true });
  const trigger = page.locator(".app-topbar").getByRole("button", { name: "记录", exact: true });
  const records = page.getByRole("dialog", { name: "创作记录" });
  await expect(workbench.getByText("最近记录", { exact: true })).toHaveCount(0);
  await expect(records).toHaveCount(0);
  const draft = workbench.getByRole("textbox", { name: "工作台草稿" });
  await draft.fill("需要保留的草稿");
  await trigger.press("Enter");
  const filters = records.getByRole("group", { name: "创作类型" });
  await expect(filters.getByRole("button")).toHaveText(["对话", "图片", "视频", "PPT"]);
  await expect(filters.getByRole("button", { name: "对话", exact: true })).toHaveAttribute("aria-pressed", "true");
  const chat = records.getByRole("button", { name: /^资料研究 / });
  await expect(chat.locator("strong")).toHaveText("资料研究");
  await expect(chat.locator("time")).toHaveAttribute("datetime", conversation.updated_at);
  await expect(records.getByRole("listitem")).toHaveCount(1);
  await expect(page).toHaveURL(/#\/home$/);
  const desktop = (await records.boundingBox())!;
  const desktopTrigger = (await trigger.boundingBox())!;
  expect(Math.abs(desktop.x + desktop.width - desktopTrigger.x - desktopTrigger.width)).toBeLessThanOrEqual(1);
  expect(desktop.y).toBeGreaterThanOrEqual(desktopTrigger.y + desktopTrigger.height);
  expect(desktop.width).toBeLessThanOrEqual(320);
  expect(desktop.height).toBeLessThanOrEqual(360);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(draft).toHaveValue("需要保留的草稿");
  await expect(page.locator(".creation-records-popover")).toHaveCount(0);
  await trigger.click();
  await expect(chat).toBeVisible();
  // 弹层重新展开时等待定位和缩放结束，避免点击落到背后的工作台。
  await records.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)).then(() => undefined));
  await filters.getByRole("button", { name: "PPT", exact: true }).click();
  const presentation = records.getByRole("button", { name: /项目路演\.pptx/ });
  await expect(presentation.getByText("项目路演.pptx", { exact: true })).toBeVisible();
  await filters.getByRole("button", { name: "图片", exact: true }).click();
  const preview = records.getByRole("button", { name: /森林插画/ }).locator("img");
  await expect(preview).toHaveJSProperty("naturalWidth", 96);
  const screenshot = testInfo.outputPath("creation-records.png");
  await page.screenshot({ path: screenshot, animations: "disabled" });
  await testInfo.attach("创作记录", { path: screenshot, contentType: "image/png" });
  const image = records.getByRole("button", { name: /海边海报/ });
  await expect(image.locator(".creation-records-media svg")).toBeVisible();
  await expect(presentation).toHaveCount(0);
  await expect(records.getByRole("button", { name: /资料研究/ })).toHaveCount(0);
  await image.click();
  await expect(page).toHaveURL(/#\/images\?task=previous-image$/);
  const detail = page.getByRole("dialog", { name: "图片详情" });
  await expect(detail.getByText("海边海报", { exact: true })).toBeVisible();
  await expect(detail.getByText(/不会自动重新提交/)).toBeVisible();
  await page.goBack();
  await expect(trigger).toBeVisible();
  await expect(detail).toHaveCount(0);
  await expect(records).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/history");
  await expect(filters).toBeVisible();
  const mobile = (await records.boundingBox())!;
  const mobileTrigger = (await trigger.boundingBox())!;
  expect(mobile.x).toBeGreaterThanOrEqual(8);
  expect(mobile.x + mobile.width).toBeLessThanOrEqual(382);
  expect(mobile.y).toBeGreaterThanOrEqual(mobileTrigger.y + mobileTrigger.height);
  expect(mobile.width).toBeLessThanOrEqual(320);
  expect(mobile.height).toBeLessThanOrEqual(360);
  await page.screenshot({ path: testInfo.outputPath("creation-records-mobile.png"), animations: "disabled" });
  await records.getByRole("button", { name: "关闭创作记录" }).click();
  await expect(records).toHaveCount(0);
  await expect(trigger).toBeInViewport();
  expect(writes).toEqual([]);
});

test("desktop sidebar keeps its layout across module navigation", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/home");
  const sidebar = page.locator("aside.sidebar");
  const navigation = sidebar.getByRole("navigation", { name: "主导航", exact: true });
  const settings = sidebar.getByRole("link", { name: "设置", exact: true });

  for (const collapsed of [false, true]) {
    const toggle = sidebar.getByRole("button", { name: collapsed ? "展开侧边栏" : "收起侧边栏" });
    const buttons = ["工作台", "对话", "我的作品", "技能中心"];
    if (collapsed) buttons.push("设置");

    for (const [button, route] of [
      [navigation.getByRole("link", { name: "我的作品" }), /#\/works$/],
      [navigation.getByRole("link", { name: "技能中心" }), /#\/skills$/],
      [navigation.getByRole("link", { name: "对话", exact: true }), /#\/chat(?:\/1)?$/],
      [settings, /#\/settings$/],
      [navigation.getByRole("link", { name: "工作台" }), /#\/home$/],
    ] as const) {
      await button.click();
      await expect(page).toHaveURL(route);
      await expect(button).toHaveAttribute("aria-current", "page");
      await expect(toggle).toHaveAttribute("aria-expanded", String(!collapsed));
      await expect.poll(async () => (await sidebar.boundingBox())?.width).toBe(collapsed ? 72 : 176);
      await expect(navigation.getByRole("link")).toHaveText(buttons);
    }

    await toggle.click();
  }
});

test("sidebar omits project and recent shortcut blocks", async ({ page }, testInfo) => {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/#/works");
    const sidebar = page.locator("aside.sidebar");
    await expect(sidebar).toBeVisible();
    await expect(sidebar.getByRole("navigation", { name: "工作区快捷入口" })).toHaveCount(0);
    await expect(sidebar.getByText("我的项目", { exact: true })).toHaveCount(0);
    await expect(sidebar.getByText("最近记录", { exact: true })).toHaveCount(0);
    const shot = testInfo.outputPath(`sidebar-without-shortcuts-${width}.png`);
    await page.screenshot({ path: shot, animations: "disabled" });
    await testInfo.attach(`侧栏无快捷分组-${width}`, { path: shot, contentType: "image/png" });
  }
});

test("conversation history groups projects and creates a project conversation", async ({ page }, testInfo) => {
  const project = { id: "press", name: "发布项目", description: "整理资料", status: "active", created_at: conversation.updated_at, updated_at: conversation.updated_at };
  const projectContext = { id: project.id, name: project.name, sources: [] };
  const created = { ...conversation, id: 3, title: "项目新对话", project_context: projectContext };
  const conversations = [conversation, { ...anotherConversation, title: "发布计划", project_context: projectContext }];
  await page.route("**/conversations", route => route.fulfill({ json: conversations }));
  await page.route("**/projects", route => route.fulfill({ json: { items: [project,
    { ...project, id: "empty", name: "空项目" }, { ...project, id: "archived", name: "已归档项目", status: "archived" },
  ] } }));
  await page.route("**/projects/press", route => route.fulfill({ json: { ...project, items: [] } }));
  await page.route("**/projects/press/conversations", route => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({ source_ids: [] });
    conversations.push(created);
    return route.fulfill({ json: created });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/home");
  const navigation = page.getByRole("navigation", { name: "移动端主导航" });
  await navigation.getByRole("link", { name: "对话", exact: true }).click();
  await page.getByRole("button", { name: "对话记录", exact: true }).click();
  const history = page.getByRole("dialog", { name: "对话记录" });
  const group = history.getByRole("region", { name: project.name });
  const toggle = group.getByRole("button", { name: project.name, exact: true });
  const projectConversation = group.getByTitle("发布计划", { exact: true });
  await expect(projectConversation).toBeVisible();
  await expect(history.getByRole("region", { name: "未归类" }).getByTitle("资料研究", { exact: true })).toBeVisible();
  await expect(history.getByRole("region", { name: "空项目" })).toBeVisible();
  await expect(history.getByRole("region", { name: "已归档项目" })).toHaveCount(0);
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(projectConversation).toBeHidden();
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const shot = testInfo.outputPath("conversation-projects.png");
  await page.screenshot({ path: shot, animations: "disabled" });
  await testInfo.attach("对话项目分组", { path: shot, contentType: "image/png" });
  await group.getByRole("button", { name: "在发布项目中新建对话" }).click();
  await expect(page).toHaveURL(/#\/chat\/projects\?id=press&new=1$/);
  const dialog = page.getByRole("dialog", { name: "管理项目" });
  await dialog.getByRole("form", { name: "新建项目对话" }).getByRole("button", { name: "创建对话", exact: true }).click();
  await expect(page).toHaveURL(/#\/chat\/3$/);
  await expect(dialog).toHaveCount(0);
});

test("mobile chat keeps long messages, editor controls and history within reach", async ({ page }) => {
  const text = "abcdef0123456789".repeat(16);
  await page.route("**/chat/messages?*", route => route.fulfill({ json: [
    { id: 1, role: "user", content: text, created_at: conversation.updated_at },
    { id: 2, role: "assistant", content: `回复 ${text}`, created_at: conversation.updated_at }
  ] }));
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/#/chat/1");
  const thread = page.getByRole("log");
  await expect(thread.getByText(`回复 ${text}`)).toBeVisible();
  expect(await thread.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const header = page.locator(".chat-session-header");
  await expect(header.getByRole("button", { name: "任务中心" })).toBeInViewport({ ratio: 1 });
  await page.getByRole("textbox", { name: "输入消息" }).fill(text);
  const expand = page.getByRole("button", { name: "展开编辑器" });
  await expect(expand).toHaveCSS("height", "44px");
  await expand.click();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "收起编辑器" }).click();
  await header.getByRole("button", { name: "对话记录" }).click();
  const drawer = page.getByRole("dialog", { name: "对话记录" });
  await expect(drawer.getByRole("searchbox")).toHaveCSS("font-size", "16px");
  await expect(drawer.getByRole("button", { name: "关闭对话记录" })).toHaveCSS("width", "44px");
  await page.setViewportSize({ width: 640, height: 320 });
  await drawer.getByRole("button", { name: `${conversation.title} 的更多操作` }).click();
  await expect(drawer.getByRole("menuitem", { name: "重命名", exact: true })).toBeInViewport();
});

test("keyboard hints follow the mobile layout without hiding chat search", async ({ page }) => {
  await page.route("**/chat/messages?*", route => route.fulfill({ json: [
    { id: 1, role: "user", content: "测试消息", created_at: conversation.updated_at }
  ] }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/chat/1");
  await page.getByRole("textbox", { name: "输入消息" }).fill("/");
  const menu = page.getByRole("listbox", { name: "快捷指令" });
  const search = menu.getByRole("option", { name: /查找/ });
  const shortcuts = menu.getByRole("option", { name: /快捷键/ });
  const hint = menu.getByText(/Enter 确认/);
  await expect(search).toBeVisible();
  await expect(shortcuts).toHaveCount(0);
  await expect(search).not.toContainText("Ctrl+F");
  await expect(hint).toBeHidden();

  await page.setViewportSize({ width: 1280, height: 844 });
  await expect(shortcuts).toBeVisible();
  await expect(search).toContainText("Ctrl+F");
  await expect(hint).toBeVisible();
});

test.describe("touch controls", () => {
  test.use({ hasTouch: true, isMobile: true });

  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const messages = Array.from({ length: 120 }, (_, i) => ({
      id: 1 + i, role: i % 2 ? "assistant" : "user", content: `测试消息${i}`, created_at: conversation.updated_at
    }));
    await page.route("**/chat/messages?*", route => route.fulfill({
      json: new URL(route.request().url()).searchParams.has("paged")
        ? { messages: messages.slice(100), has_more: true, next_before_id: 101, remaining_count: 100 }
        : messages
    }));
  });

  test("thread search fits paginated history on small phones", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto("/#/chat/1");
    await page.getByRole("textbox", { name: "输入消息" }).fill("/");
    await page.getByRole("option", { name: /查找/ }).tap();
    const panel = page.getByRole("search", { name: "会话内查找" });
    const field = panel.getByRole("searchbox");
    await field.fill("测试");
    const counter = panel.locator(".chat-thread-search-count");
    await expect(counter).toHaveText(/1 \/ /);
    await expect(panel.getByRole("button")).toHaveCount(4);
    await expect(panel.locator("[title]")).toHaveCount(0);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 640 });
      expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await expect(field).toHaveCSS("font-size", "16px");
      for (const button of await panel.getByRole("button").all()) {
        await expect(button).toBeInViewport({ ratio: 1 });
        expect(await button.evaluate(el => Math.min(el.clientWidth, el.clientHeight))).toBeGreaterThanOrEqual(44);
      }
      await panel.getByRole("button", { name: "下一处" }).tap();
      await expect(counter).toHaveText(/2 \/ /);
      await panel.getByRole("button", { name: "上一处" }).tap();
      await expect(counter).toHaveText(/1 \/ /);
    }
    await page.setViewportSize({ width: 320, height: 568 });
    await panel.getByRole("button", { name: "加载全部历史以搜索完整对话" }).tap();
    await expect(counter).toHaveText("1 / 120");
    await expect(panel.getByRole("button")).toHaveCount(3);
    await panel.getByRole("button", { name: "关闭查找" }).tap();
    await expect(panel).toBeHidden();
  });

  test("wide screens hide shortcut guidance and describe Enter correctly", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto("/#/chat/1");
    const input = page.getByRole("textbox", { name: "输入消息" });
    await input.fill("第一行");
    await input.press("Enter");
    await expect(input).toHaveValue("第一行\n");
    await expect(input).toHaveAccessibleDescription(/回车换行/);
    await input.fill("/");
    const menu = page.getByRole("listbox", { name: "快捷指令" });
    await expect(menu.getByRole("option", { name: /查找/ })).toBeVisible();
    await expect(menu.getByRole("option", { name: /快捷键/ })).toHaveCount(0);
    await expect(menu).not.toContainText("Ctrl+F");
    await expect(menu.getByText(/Enter 确认/)).toBeHidden();
    await page.goto("/#/home");
    const trigger = page.getByRole("button", { name: "全局搜索", exact: true });
    await expect(trigger).toHaveAttribute("title", "全局搜索");
    await trigger.tap();
    const dialog = page.getByRole("dialog", { name: "全局搜索" });
    await expect(dialog.getByRole("textbox", { name: "关键词" })).toHaveCSS("font-size", "16px");
    await expect(dialog.locator("footer")).toBeHidden();
  });

  for (const [width, height, visibleHeight] of [[320, 568, 256], [844, 390, 190], [1024, 768, 420]]) {
    test(`slash menu and search stay above the soft keyboard at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto("/#/chat/1");
      await page.getByRole("textbox", { name: "输入消息" }).fill("/");
      const menu = page.getByRole("listbox", { name: "快捷指令" });
      await expect(menu.getByRole("option", { name: /查找/ })).toBeVisible();
      await expect(menu.getByRole("option", { name: /快捷键/ })).toHaveCount(0);
      const offsetTop = 16;
      await page.evaluate(({ visibleHeight, offsetTop }) => {
        const viewport = window.visualViewport!;
        Object.defineProperty(viewport, "height", { configurable: true, value: visibleHeight });
        Object.defineProperty(viewport, "offsetTop", { configurable: true, value: offsetTop });
        viewport.dispatchEvent(new Event("resize"));
      }, { visibleHeight, offsetTop });
      await expect(page.locator("html")).toHaveAttribute("data-keyboard-open", "");
      await expect.poll(() => menu.evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(offsetTop);
      expect(await menu.evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(44);
      const send = page.getByRole("button", { name: "发送", exact: true });
      await expect.poll(() => send.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(offsetTop + visibleHeight);
      await menu.getByRole("option", { name: /查找/ }).tap();
      const search = page.getByRole("search", { name: "会话内查找" });
      await expect(search).toBeInViewport({ ratio: 1 });
      expect(await search.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(offsetTop + visibleHeight);
      await search.getByRole("button", { name: "关闭查找" }).tap();
      await page.evaluate(() => {
        const viewport = window.visualViewport!;
        Reflect.deleteProperty(viewport, "height");
        Reflect.deleteProperty(viewport, "offsetTop");
        viewport.dispatchEvent(new Event("resize"));
      });
      await expect(page.locator("html")).not.toHaveAttribute("data-keyboard-open");
      await expect(send).toBeInViewport({ ratio: 1 });
    });
  }

  // iOS 弹出键盘时会平移可视视口（offsetTop > 0），固定定位的对话页需贴合可视视口，输入框与键盘之间不能留白。
  for (const [width, height, visibleHeight, offsetTop] of [[390, 844, 470, 374], [390, 844, 470, 0], [320, 568, 256, 312], [844, 390, 190, 120], [1024, 768, 420, 300]]) {
    test(`chat dock follows the visual viewport at ${width}px with offsetTop ${offsetTop}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto("/#/chat/1");
      await page.getByRole("textbox", { name: "输入消息" }).tap();
      const dock = page.locator(".chat-dock.assistant-page");
      const form = page.locator(".chat-composer form");
      const closedTop = await dock.evaluate(el => el.getBoundingClientRect().top);
      await page.evaluate(({ visibleHeight, offsetTop }) => {
        const viewport = window.visualViewport!;
        Object.defineProperty(viewport, "height", { configurable: true, value: visibleHeight });
        Object.defineProperty(viewport, "offsetTop", { configurable: true, value: offsetTop });
        viewport.dispatchEvent(new Event("resize"));
      }, { visibleHeight, offsetTop });
      await expect(page.locator("html")).toHaveAttribute("data-keyboard-open", "");
      const keyboardTop = offsetTop + visibleHeight;
      await expect.poll(() => dock.evaluate(el => Math.round(el.getBoundingClientRect().top))).toBe(offsetTop);
      expect(await dock.evaluate(el => Math.round(el.getBoundingClientRect().bottom))).toBe(keyboardTop);
      const gap = keyboardTop - await form.evaluate(el => Math.round(el.getBoundingClientRect().bottom));
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThanOrEqual(24);
      await page.evaluate(() => {
        const viewport = window.visualViewport!;
        Reflect.deleteProperty(viewport, "height");
        Reflect.deleteProperty(viewport, "offsetTop");
        viewport.dispatchEvent(new Event("resize"));
      });
      await expect(page.locator("html")).not.toHaveAttribute("data-keyboard-open");
      await expect.poll(() => dock.evaluate(el => el.getBoundingClientRect().top)).toBe(closedTop);
      expect(await dock.evaluate(el => Math.round(el.getBoundingClientRect().bottom))).toBe(height);
    });
  }

  // WebKit 可能在 resize 时给出旧的 offsetTop 且之后不再派发事件；iOS 还会把窗口滚动量计入 offsetTop。
  for (const [name, laterOffsetTop, scrollY, dockTop] of [["stale offset", 374, 0, 374], ["window scroll", 374, 374, 0]] as const) {
    test(`chat composer sits on the keyboard with ${name}`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/#/chat/1");
      await page.getByRole("textbox", { name: "输入消息" }).tap();
      await page.evaluate(({ laterOffsetTop, scrollY }) => {
        const viewport = window.visualViewport!;
        Object.defineProperty(viewport, "height", { configurable: true, value: 470 });
        Object.defineProperty(viewport, "offsetTop", { configurable: true, value: 0 });
        viewport.dispatchEvent(new Event("resize"));
        Object.defineProperty(viewport, "offsetTop", { configurable: true, value: laterOffsetTop });
        Object.defineProperty(window, "scrollY", { configurable: true, value: scrollY });
        if (scrollY) viewport.dispatchEvent(new Event("scroll"));
      }, { laterOffsetTop, scrollY });
      const dock = page.locator(".chat-dock.assistant-page");
      const form = page.locator(".chat-composer form");
      await expect.poll(() => dock.evaluate(el => Math.round(el.getBoundingClientRect().top))).toBe(dockTop);
      expect(await form.evaluate(el => Math.round(el.getBoundingClientRect().bottom))).toBe(dockTop + 470 - 12);
    });
  }

  test("empty chat composer sits on the keyboard without quick starts", async ({ page }) => {
    await page.route("**/conversations", route => route.fulfill({ json: [] }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#/chat");
    await expect(page.locator(".chat-workspace.is-empty .chat-welcome-support")).toBeVisible();
    await page.getByRole("textbox", { name: "输入消息" }).tap();
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Object.defineProperty(viewport, "height", { configurable: true, value: 470 });
      Object.defineProperty(viewport, "offsetTop", { configurable: true, value: 374 });
      viewport.dispatchEvent(new Event("resize"));
    });
    await expect(page.locator(".chat-welcome-support")).toBeHidden();
    const gap = () => page.locator(".chat-composer form").evaluate(el => 844 - Math.round(el.getBoundingClientRect().bottom));
    await expect.poll(gap).toBeLessThanOrEqual(24);
    expect(await gap()).toBeGreaterThanOrEqual(0);
  });

  for (const width of [320, 1024]) {
    test(`creation records have reachable filters at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 768 });
      await page.goto("/#/home");
      await page.getByRole("button", { name: "记录", exact: true }).tap();
      const popup = page.getByRole("dialog", { name: "创作记录" });
      await expect(popup).toHaveCSS("opacity", "1");
      const field = popup.getByLabel("筛选创作记录");
      await field.fill("资料");
      await expect(field).toHaveCSS("font-size", "16px");
      const clear = popup.getByRole("button", { name: "清空筛选" });
      const close = popup.getByRole("button", { name: "关闭创作记录" });
      const filters = popup.getByRole("group", { name: "创作类型" }).getByRole("button");
      for (const control of [field, clear, close, ...await filters.all()]) {
        const box = (await control.boundingBox())!;
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      }
      await clear.tap();
      await expect(field).toHaveValue("");
      await close.tap();
      await expect(popup).toBeHidden();
    });
  }
});

test("global search opens a source without starting a task", async ({ page }, testInfo) => {
  await page.route("**/search?*", async route => {
    expect(route.request().method()).toBe("GET");
    expect(new URL(route.request().url()).searchParams.get("q")).toBe("海边");
    return route.fulfill({ json: { items: [{ kind: "image", id: "previous-image", title: "图片记录", updated_at: conversation.updated_at, conversation_id: 1, status: "uncertain" }], has_more: false } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/home");
  await page.getByRole("group", { name: "工作区工具" }).getByRole("button", { name: "全局搜索" }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "全局搜索" });
  const field = dialog.getByRole("textbox", { name: "关键词" });
  await field.fill("海边");
  await field.press("Enter");
  const result = dialog.getByRole("button", { name: "图片记录 图片记录" });
  await expect(result).toBeVisible();
  await page.setViewportSize({ width: 820, height: 844 });
  await expect(dialog.locator("footer")).toBeHidden();
  await page.setViewportSize({ width: 821, height: 844 });
  await expect(dialog.locator("footer")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const shot = testInfo.outputPath("global-search-mobile.png");
  await page.screenshot({ path: shot, animations: "disabled" });
  await testInfo.attach("全局搜索", { path: shot, contentType: "image/png" });
  await result.click();
  await expect(page).toHaveURL(/#\/images\?task=previous-image$/);
  await expect(page.getByRole("dialog", { name: "图片详情" }).getByText("海边海报", { exact: true })).toBeVisible();
});

test("works and image details keep gallery controls visible and switch the active original", async ({ page }) => {
  const assets = ["first", "second"].map(id => ({
    id, original_filename: id + ".svg", kind: "image", origin: "generated", width: 900, height: 900, parse_status: "parsed"
  }));
  const task = {
    id: "previous-image", prompt: "橙色包装", status: "done", created_at: conversation.updated_at,
    conversation_id: 1, profile_id: null, model_name: "测试模型", size: "auto", assets
  };
  await page.route("**/image-studio/history*", route => route.fulfill({ json: { items: [task], has_more: false } }));
  await page.route("**/image-studio/tasks/previous-image", route => route.fulfill({ json: task }));
  await page.route("**/chat-assets/**", route => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><circle cx="450" cy="450" r="400" fill="orange"/></svg>'
  }));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const path of ["works", "images?task=previous-image"]) {
      await page.goto("/#/" + path);
      if (path === "works") await page.getByRole("button", { name: "打开 first.svg" }).click();
      const dialog = page.getByRole("dialog", { name: path === "works" ? "作品详情" : "图片详情" });
      await expect(dialog.getByRole("img", { name: "first.svg" })).toBeVisible();
      await expect(dialog.getByRole("button", { name: path === "works" ? "下载原图" : "编辑图片" })).toBeInViewport({ ratio: 1 });
      await dialog.getByRole("button", { name: "第 2 张" }).click();
      await expect(dialog.getByRole("img", { name: "second.svg" })).toBeVisible();
      await dialog.getByRole("button", { name: "查看原图" }).click();
      await page.keyboard.press("ArrowRight");
      await expect(dialog.getByRole("img", { name: "first.svg" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog.getByRole("button", { name: "第 1 张" })).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    }
  }
});

test("projects open linked final works without generating or copying them", async ({ page }, testInfo) => {
  const date = "2026-09-22T08:00:00Z";
  let archived = false;
  await page.route("**/projects/press", async route => {
    if (route.request().method() === "PATCH") {
      expect(route.request().postDataJSON()).toEqual({ status: "archived" });
      archived = true;
    }
    return route.fulfill({ json: {
      id: "press", name: "发布项目", description: "整理发布资料", status: archived ? "archived" : "active", created_at: date, updated_at: date,
      items: [{ kind: "final_work", source_id: "draft", title: "发布说明.pptx", conversation_id: null }],
    } });
  });
  await page.route("**/works/final", route => route.fulfill({ json: { items: [{ id: "draft", kind: "presentation", filename: "发布说明.pptx", created_at: date, media_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation", size: 11 }] } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/projects?id=press");
  await page.getByRole("button", { name: "归档项目", exact: true }).click();
  await expect(page.getByText("状态：已归档")).toBeVisible();
  const screenshot = testInfo.outputPath("project-mobile.png");
  await page.screenshot({ path: screenshot, animations: "disabled" });
  await testInfo.attach("我的项目", { path: screenshot, contentType: "image/png" });
  await page.getByRole("button", { name: /^发布说明\.pptx/ }).click();
  await expect(page).toHaveURL(/#\/works\?work=final_work%3Adraft$/);
  await expect(page.getByRole("dialog").getByRole("heading", { name: "发布说明.pptx" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "发布项目" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^发布说明\.pptx/ })).toBeVisible();
});

test("task notifications open the original receipt without resubmitting", async ({ page }, testInfo) => {
  const writes: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET" && path !== "/agent/model-selection/preview") writes.push(path);
  });
  await page.route("**/task-center", route => route.fulfill({ json: { items: [{
    kind: "image", id: "previous-image", title: "图片生成", status: "outcome_unknown", updated_at: conversation.updated_at,
    source: { kind: "image", id: "previous-image" }, notification_key: "image:previous-image:outcome_unknown",
  }], has_more: false } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/chat/1");
  const tools = page.getByRole("group", { name: "工作区工具" });
  await tools.getByRole("button", { name: "任务中心" }).click();
  const tasks = page.getByRole("dialog", { name: "任务中心" });
  await expect(tasks.getByText(/结果待核实/)).toBeVisible();
  await tasks.getByRole("button", { name: "通知", exact: true }).click();
  const notification = page.getByRole("dialog", { name: "通知" });
  await expect(notification.getByText(/不会自动重新提交/)).toBeVisible();
  const screenshot = testInfo.outputPath("task-notifications-mobile.png");
  await page.screenshot({ path: screenshot, animations: "disabled" });
  await testInfo.attach("任务通知", { path: screenshot, contentType: "image/png" });
  await notification.getByRole("button", { name: "查看来源：图片生成" }).click();
  await expect(page.getByRole("dialog", { name: "图片详情" }).getByText("海边海报", { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});

test("mobile navigation keeps settings reachable through the account menu", async ({ page }, testInfo) => {
  await page.route("**/agent/settings", route => route.fulfill({ json: defaultAgentSettings }));
  await page.route(/\/works\?/, route => route.fulfill({ json: {
    items: new URL(route.request().url()).searchParams.get("kind") !== "presentation" ? [] : [{
      key: "final_work:mobile-work", kind: "presentation", origin: "archived", title: "活动方案.pptx",
      filename: "活动方案.pptx", created_at: conversation.updated_at, size_bytes: 18, summary: "",
      projects: [], versions: [], slides: [], download_path: "/works/final/mobile-work/file",
      project_ref: { kind: "final_work", source_id: "mobile-work" }
    }], total: Number(new URL(route.request().url()).searchParams.get("kind") === "presentation"),
    has_more: false, counts: { image: 0, presentation: 1, video: 0, trash: 0 }
  } }));
  await page.addInitScript(() => localStorage.setItem("tuantuan-sidebar:e2e@local.test", "collapsed"));
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 770 });
    await page.goto("/#/chat/1");
    const navigation = page.getByRole("navigation", { name: "移动端主导航" });
    await expect(navigation.getByRole("link")).toHaveText([
      "工作台", "对话", "作品", "技能", "设置"
    ]);
    const labels = await navigation.locator(".mobile-nav-item span").evaluateAll(elements => elements.map(element => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    }));
    expect(labels).toHaveLength(5);
    for (let index = 1; index < labels.length; index += 1) {
      expect(labels[index].left).toBeGreaterThanOrEqual(labels[index - 1].right - 1);
    }
    await navigation.getByRole("link", { name: "工作台", exact: true }).click();
    const entry = page.getByRole("region", { name: "工作台" });
    await expect(entry.getByRole("textbox", { name: "工作台草稿" })).toBeVisible();
    await expect(page.locator(".home-content")).toHaveCSS("margin-left", "0px");
    await entry.getByRole("button", { name: "查看视频工作区" }).click();
    await expect(page).toHaveURL(/#\/video$/);
    await expect(page.getByRole("region", { name: "视频创作工作台" })).toBeVisible();
    await navigation.getByRole("link", { name: "我的作品", exact: true }).click();
    await expect(page).toHaveURL(/#\/works$/);
    const works = page.getByRole("region", { name: "我的作品" });
    await expect(page.locator(".works-page-host > .app-topbar")).toBeHidden();
    await expect(works.getByText("创作空间", { exact: true })).toBeHidden();
    await expect(works.getByRole("heading", { name: "我的作品", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(works.getByText(/生成的图片、演示文稿和视频都会汇集在这里/)).toBeHidden();
    // 第二个视口会保留上次选中的演示文稿分类。
    await works.getByRole("button", { name: "图片", exact: true }).click();
    await expect(works.getByRole("heading", { name: "还没有图片" })).toBeVisible();
    const videos = works.getByRole("button", { name: "视频", exact: true });
    await videos.click();
    await expect(videos).toHaveAttribute("aria-pressed", "true");
    await expect(works.getByRole("heading", { name: "还没有视频" })).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`mobile-video-${width}.png`), animations: "disabled" });
    const presentations = works.getByRole("button", { name: "演示文稿 1", exact: true });
    await presentations.click();
    await expect(presentations).toHaveAttribute("aria-pressed", "true");
    await expect(presentations).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
    const work = works.getByRole("button", { name: "打开 活动方案.pptx", exact: true });
    await expect(work).toBeInViewport();
    await expect.poll(async () => {
      const grid = (await works.locator(".studio-grid").boundingBox())!;
      return [Math.round(grid.x), Math.round(width - grid.x - grid.width)];
    }).toEqual([16, 16]);
    await page.screenshot({ path: testInfo.outputPath(`mobile-works-${width}.png`), animations: "disabled" });
    await work.click();
    const detail = page.getByRole("dialog", { name: "作品详情" });
    await expect(detail.getByRole("heading", { name: "活动方案.pptx" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(detail).toBeHidden();
    await navigation.getByRole("link", { name: "工作台", exact: true }).click();
    await expect(page).toHaveURL(/#\/home$/);
    await page.getByRole("button", { name: "记录", exact: true }).click();
    const records = page.getByRole("dialog", { name: "创作记录" });
    await expect(records).toHaveCSS("opacity", "1");
    const record = records.getByRole("button", { name: /资料研究/ });
    await expect(record).toBeInViewport({ ratio: 1 });
    await record.click();
    await expect(page).toHaveURL(/#\/chat\/1$/);
    await expect(page.getByRole("button", { name: /[收展][起开]侧边栏/ })).toBeHidden();
    await expect(page.locator("aside.sidebar")).toHaveClass(/collapsed/);
    await expect(page.getByRole("button", { name: "返回首页", exact: true })).toBeInViewport();
    const account = page.getByRole("button", { name: "账号菜单", exact: true });
    await expect(account).toBeInViewport();
    await account.click();
    const menu = page.getByRole("menu", { name: "账号菜单" });
    await expect(menu.getByRole("menuitem")).toHaveText(["我的文件", "账号与安全", "退出登录"]);
    const menuBox = (await menu.boundingBox())!;
    expect(menuBox.x).toBeGreaterThanOrEqual(0);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(width);
    expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(770);
    await page.keyboard.press("Escape");
    await navigation.getByRole("link", { name: "设置", exact: true }).click();
    await expect(page).toHaveURL(/#\/settings$/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByRole("button", { name: "返回首页", exact: true }).click();
    await expect(page).toHaveURL(/#\/home$/);
  }
});

test("long conversations keep one scroll viewport without blank space above the composer", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("tuantuan-theme", "dark"));
  const source = { title: "参考资料", url: "https://example.com/reference", domain: "example.com" };
  const messages = Array.from({ length: 6 }, (_, index) => [
    { id: index * 2 + 1, role: "user", content: `问题 ${index + 1}`, created_at: conversation.updated_at },
    {
      id: index * 2 + 2, role: "assistant", created_at: conversation.updated_at,
      content: `${"这是一段用于验证长对话滚动的回答。\n\n".repeat(20)}[参考资料](${source.url})`,
      payload: { agent: {
        provider: "mock", platform: "local", status: "done", rounds: 1,
        events: [{ round: 1, tool_call_id: `search-${index}`, tool_name: "search_public_web", status: "done", message: "已检索", data: { sources: [source] } }]
      } }
    }
  ]).flat();
  let currentMessages = messages;
  await page.route("**/chat/messages?*", route => route.fulfill({ json: currentMessages }));
  await page.route("**/conversations/1/fork", route => {
    expect(route.request().postDataJSON().before_message_id).toBe(11);
    currentMessages = messages.slice(0, -2);
    return route.fulfill({ json: { ...anotherConversation, message_count: currentMessages.length } });
  });
  await page.route("**/ag-ui", route => {
    const { threadId, runId } = route.request().postDataJSON();
    const [userMessage, originalAnswer] = messages.slice(-2);
    const assistantMessage = { ...originalAnswer, content: `重新生成的回答。\n\n${originalAnswer.content}` };
    currentMessages = [...currentMessages, userMessage, assistantMessage];
    const events = [
      { type: "RUN_STARTED", threadId, runId },
      { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } },
      { type: "RUN_FINISHED", threadId, runId },
    ];
    return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
  });
  await page.setViewportSize({ width: 1088, height: 770 });
  await page.goto("/#/chat/1");
  await expect(page.locator(".message.assistant")).toHaveCount(6);

  const surface = page.locator(".chat-thread-surface");
  const viewport = page.getByRole("log");
  const assertSingleViewport = async () => {
    await expect.poll(() => surface.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    const [surfaceBox, viewportBox] = await Promise.all([surface.boundingBox(), viewport.boundingBox()]);
    expect(viewportBox!.y).toBeCloseTo(surfaceBox!.y, 0);
    expect(viewportBox!.height).toBeCloseTo(surfaceBox!.height, 0);
  };
  await assertSingleViewport();
  const composer = page.locator(".chat-composer");
  expect((await composer.locator(".creation-entry-form").boundingBox())!.height).toBeLessThanOrEqual(130);
  await expect(composer.getByRole("group", { name: "技能与外部工具" })).toHaveCount(0);
  await expect(composer.locator(".creation-entry-form")).toBeInViewport();
  expect((await composer.boundingBox())!.height).toBeLessThanOrEqual(200);
  const [questionBox, answerBox] = await Promise.all([
    // The question includes its in-flow toolbar, even while the controls are hidden.
    page.locator(".message.user").last().boundingBox(),
    page.locator(".message.assistant").last().boundingBox()
  ]);
  expect(answerBox!.y - questionBox!.y - questionBox!.height).toBeLessThanOrEqual(24);
  const idleHeight = (await viewport.boundingBox())!.height;
  await page.getByRole("textbox", { name: "输入消息" }).focus();
  expect((await viewport.boundingBox())!.height).toBeCloseTo(idleHeight, 0);
  await page.getByRole("button", { name: "查看全部 1 个来源", exact: true }).last().click();
  const panel = page.getByRole("complementary", { name: "来源详情" });
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "关闭来源详情", exact: true }).click();
  await expect(panel).toBeHidden();
  await assertSingleViewport();

  for (const width of [777, 390, 1088]) {
    await page.setViewportSize({ width, height: 770 });
    await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const jump = page.getByRole("button", { name: /回到最新/ });
    await expect(jump).toBeHidden();
    const [viewportBefore, composerBefore] = await Promise.all([viewport.boundingBox(), composer.boundingBox()]);
    const scrollHeight = await viewport.evaluate(el => el.scrollHeight);
    await viewport.evaluate(el => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect(jump).toBeVisible();
    await assertSingleViewport();
    const [viewportAfter, composerAfter, jumpBox] = await Promise.all([viewport.boundingBox(), composer.boundingBox(), jump.boundingBox()]);
    expect(viewportAfter!.height).toBeCloseTo(viewportBefore!.height, 0);
    expect(composerAfter!.y).toBeCloseTo(composerBefore!.y, 0);
    expect(await viewport.evaluate(el => el.scrollHeight)).toBe(scrollHeight);
    expect(jumpBox!.y + jumpBox!.height).toBeLessThan(composerAfter!.y);
    expect(jumpBox!.y + jumpBox!.height).toBeGreaterThan(composerAfter!.y - 24);
    const overlayBox = await page.locator(".chat-main > .chat-thread-overlay").boundingBox();
    expect(overlayBox!.width).toBeCloseTo(jumpBox!.width, 0);
    await expect.poll(() => viewport.evaluate((el, y) => {
      const hit = document.elementFromPoint(el.getBoundingClientRect().left + 24, y);
      return el.contains(hit);
    }, jumpBox!.y + jumpBox!.height / 2)).toBe(true);
    await jump.click();
    await expect(jump).toBeHidden();
    await assertSingleViewport();
    const [viewportBox, lastMessageBox] = await Promise.all([
      viewport.boundingBox(), page.locator(".message.assistant").last().boundingBox()
    ]);
    const bottomGap = viewportBox!.y + viewportBox!.height - lastMessageBox!.y - lastMessageBox!.height;
    expect(bottomGap).toBeGreaterThanOrEqual(0);
    expect(bottomGap).toBeLessThanOrEqual(64);
  }

  await page.setViewportSize({ width: 390, height: 640 });
  const sessionHeader = page.locator(".chat-session-header");
  expect((await sessionHeader.boundingBox())!.height).toBe(44);
  expect((await composer.locator(".creation-entry-form").boundingBox())!.height).toBeLessThanOrEqual(130);
  const regenerate = viewport.getByRole("button", { name: "重新生成回答", exact: true }).last();
  await expect(regenerate).toHaveCSS("width", "44px");
  await regenerate.focus();
  await regenerate.press("Enter");
  await expect(viewport.getByText("重新生成的回答。", { exact: true })).toBeVisible();
  await expect(composer.getByRole("button", { name: "撤销", exact: true })).toHaveCount(0);
  expect((await viewport.boundingBox())!.height).toBeGreaterThanOrEqual(640 * 0.45);
  const latest = page.getByRole("button", { name: /回到最新/ });
  await viewport.hover();
  await page.mouse.wheel(0, -1200);
  await expect(latest).toBeVisible();
  await expect(latest.locator(".chat-jump-latest-label")).toBeHidden();
  expect((await latest.boundingBox())!.width).toBe(44);
  await page.screenshot({ path: testInfo.outputPath("mobile-reading-space.png"), animations: "disabled" });
});

test("home web search choice reaches the first message and the new conversation", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("tuantuan-theme", "dark"));
  const requests: boolean[] = [];
  await page.route("**/ag-ui", async route => {
    const { threadId, runId, messages, forwardedProps } = route.request().postDataJSON();
    requests.push(forwardedProps.webSearch);
    const userMessage = { id: 101, role: "user", content: messages.at(-1).content, created_at: "2026-09-22T08:00:00Z" };
    const assistantMessage = { id: 102, role: "assistant", content: "这是模拟回复。", created_at: userMessage.created_at };
    const events = [
      { type: "RUN_STARTED", threadId, runId },
      { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } },
      { type: "RUN_FINISHED", threadId, runId },
    ];
    return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
  });
  await page.setViewportSize({ width: 1279, height: 1253 });
  await page.goto("/#/home");
  const home = page.getByRole("region", { name: "工作台", exact: true });
  const toggle = home.getByRole("button", { name: "联网搜索" });
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await toggle.hover();
  await expect(toggle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle.locator("svg")).toHaveCSS("stroke-width", "2.75px");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await page.locator(".creation-entry-form:visible").screenshot({ path: testInfo.outputPath("home-web-search-desktop.png") });
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize({ width: 320, height: 740 });
  for (const name of ["添加资料", "联网搜索", "语音输入", "发送"]) {
    await expect(home.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
  }
  await expect(toggle.locator("span")).toBeHidden();
  await page.locator(".creation-entry-form:visible").screenshot({ path: testInfo.outputPath("home-web-search-mobile.png") });
  await home.getByRole("textbox", { name: "工作台草稿" }).fill("查找最新公开资料");
  await home.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page).toHaveURL(/#\/chat\/2$/);
  await expect.poll(() => requests).toEqual([true]);
  const chatToggle = page.getByRole("button", { name: "联网搜索", exact: true });
  await expect(chatToggle).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(chatToggle).toHaveAttribute("aria-pressed", "true");
  expect(requests).toEqual([true]);
});

test("workbench, new chats and saved chats share the same composer", async ({ page }) => {
  const message = { id: 101, role: "user", content: "帮我整理周末活动计划。", created_at: conversation.updated_at };
  const output = process.env.CI ? resolve("../..", "output", "playwright") : resolve("..", "output", "unified-composer");
  await mkdir(output, { recursive: true });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/conversations", route => route.fulfill({ json: [{ ...conversation, message_count: 1 }, anotherConversation] }));
  await page.route("**/chat/messages?*", route => {
    const id = new URL(route.request().url()).searchParams.get("conversation_id");
    return route.fulfill({ json: id === "1" ? [message] : [] });
  });

  const layout = async () => {
    const form = page.locator(".creation-entry-form:visible");
    await expect(form).toHaveCount(1);
    for (const name of ["添加资料", "联网搜索", "语音输入", "发送"]) {
      await expect(form.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
    }
    await expect(form.getByText(/团团内核|DeepSeek Harness/)).toHaveCount(0);
    return form.evaluate(el => {
      const style = getComputedStyle(el);
      const frame = el.getBoundingClientRect();
      // 首页滚动区为焦点轮廓留有内边距，比较工具栏内容区的起点。
      const toolbar = el.querySelector(".creation-entry-footer")!;
      return {
        height: frame.height,
        toolbarOffset: toolbar.getBoundingClientRect().top + parseFloat(getComputedStyle(toolbar).paddingTop) - frame.top,
        background: style.backgroundColor,
        borderRadius: style.borderRadius,
        padding: style.padding
      };
    });
  };

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/#/home");
    const expected = await layout();
    await page.goto("/#/chat/2");
    await expect(page.getByRole("heading", { name: "今天，想完成什么？" })).toBeVisible();
    expect(await layout()).toEqual(expected);
    const emptyWidth = (await page.locator(".creation-entry-form:visible").boundingBox())!.width;
    await page.goto("/#/chat/1");
    await expect(page.getByText(message.content, { exact: true })).toBeVisible();
    expect(await layout()).toEqual(expected);
    const form = page.locator(".creation-entry-form:visible");
    const idle = (await form.boundingBox())!;
    expect(idle.width).toBeCloseTo(emptyWidth, 0);
    await form.getByRole("textbox").focus();
    expect((await form.boundingBox())!.y).toBeCloseTo(idle.y, 0);
    await page.screenshot({ path: resolve(output, `unified-composer-history-${width}.png`), animations: "disabled" });
  }
});

test("home sending keeps the input at the bottom with conversation messages above it", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("tuantuan-theme", "dark"));
  await page.setViewportSize({ width: 1279, height: 1000 });
  let releaseFirst!: () => void;
  const firstReply = new Promise<void>(resolve => { releaseFirst = resolve; });
  const requests: string[] = [];
  await page.route("**/ag-ui", async route => {
    const { threadId, runId, messages } = route.request().postDataJSON();
    const content = messages.at(-1).content;
    requests.push(content);
    if (requests.length === 1) await firstReply;
    const userMessage = { id: requests.length * 2 + 100, role: "user", content, created_at: "2026-09-22T08:00:00Z" };
    const assistantMessage = { id: userMessage.id + 1, role: "assistant", content: `已完成：${content}`, created_at: userMessage.created_at };
    const events = [
      { type: "RUN_STARTED", threadId, runId },
      { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } },
      { type: "RUN_FINISHED", threadId, runId },
    ];
    return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
  });
  await page.goto("/#/home");
  const homeInput = page.getByRole("textbox", { name: "工作台草稿" });
  const before = await page.locator(".creation-entry-form:visible").boundingBox();
  await homeInput.fill("帮我写一份活动计划");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page).toHaveURL(/#\/chat\/2$/);
  const input = page.getByRole("textbox", { name: "输入消息", exact: true });
  const frame = page.locator(".creation-entry-form:visible");
  await expect(frame).toHaveCount(1);
  await expect(frame.getByRole("button", { name: "停止生成" })).toBeVisible();
  const after = (await frame.boundingBox())!;
  expect(after.width).toBeCloseTo(before!.width, 0);
  expect(after.y).toBeGreaterThan(700);
  expect(after.height).toBeCloseTo(before!.height, 0);
  const thread = page.locator(".chat-thread");
  expect((await thread.boundingBox())!.y + (await thread.boundingBox())!.height).toBeLessThanOrEqual(after.y);
  await expect(page.getByRole("heading", { name: "让想法成为现实" })).toHaveCount(0);
  await expect(page.getByText("探索创作灵感", { exact: true })).toHaveCount(0);
  releaseFirst();
  await expect(page.getByText("已完成：帮我写一份活动计划", { exact: true })).toBeVisible();
  await input.fill("再补上执行步骤");
  await frame.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("已完成：再补上执行步骤", { exact: true })).toBeVisible();
  expect(requests).toEqual(["帮我写一份活动计划", "再补上执行步骤"]);
  await page.screenshot({ path: testInfo.outputPath("home-chat-desktop.png"), animations: "disabled" });
  await page.setViewportSize({ width: 320, height: 740 });
  for (const name of ["添加资料", "联网搜索", "语音输入", "发送"]) await expect(frame.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("home-chat-mobile.png"), animations: "disabled" });
  await page.reload();
  await expect(frame).toHaveCount(1);
  expect(requests).toHaveLength(2);
});

for (const theme of ["light", "dark"]) {
  test(`home typing uses only the outer focus frame in ${theme} theme`, async ({ page }, testInfo) => {
    await page.addInitScript(value => localStorage.setItem("tuantuan-theme", value), theme);
    await page.goto("/#/home");
    const input = page.getByRole("textbox", { name: "工作台草稿" });
    await input.fill("输入时只保留外层输入框");
    await expect(input).toBeFocused();
    await expect(input).toHaveCSS("outline-width", "0px");
    await expect(input).toHaveCSS("box-shadow", "none");
    await expect(input).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(page.locator(".creation-entry-form:visible")).not.toHaveCSS("box-shadow", "none");
    await page.locator(".creation-entry-form:visible").screenshot({ path: testInfo.outputPath(`home-focus-${theme}.png`) });
  });
}

test("home has an icon-only attachment action and an inline model picker that carries into the first message", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("tuantuan-theme", "dark"));
  const connection = { id: "fixture", name: "测试服务", model_base_url: "https://fixture.test/v1", model_protocol: "openai", api_key_configured: true, enabled: true, revision: 1 };
  const profiles = ["model-a", "model-b"].map(model_name => ({ id: model_name, connection_id: connection.id, model_name, enabled: true, revision: 1, capabilities: { chat: "supported" } }));
  const catalog = { connections: [connection], profiles, default_profile_id: "model-a" };
  await page.route("**/agent/model-connections", route => route.fulfill({ json: catalog }));
  await page.route("**/agent/model-connections/fixture/catalog", route => route.fulfill({ json: { connection_id: "fixture", connection_revision: 1, models: ["model-a", "model-b"], cache_age_seconds: 0 } }));
  await page.route("**/agent/model-connections/fixture/discover", route => route.fulfill({ json: { models: ["model-a", "model-b"] } }));
  let created = { ...anotherConversation, model_profile_id: null as string | null };
  let requestModel: string | null | undefined;
  const writes: string[] = [];
  page.on("request", request => { if (["POST", "PATCH"].includes(request.method())) writes.push(new URL(request.url()).pathname); });
  await page.route("**/conversations", route => {
    if (route.request().method() === "POST") created = { ...created, model_profile_id: route.request().postDataJSON().model_profile_id ?? null };
    return route.fulfill({ json: route.request().method() === "POST" ? created : [conversation, created] });
  });
  await page.route("**/ag-ui", route => {
    const { threadId, runId, messages, forwardedProps } = route.request().postDataJSON();
    requestModel = forwardedProps.modelProfileId;
    const userMessage = { id: 101, role: "user", content: messages.at(-1).content, created_at: "2026-09-22T08:00:00Z" };
    const assistantMessage = { id: 102, role: "assistant", content: "所选模型已回复。", created_at: userMessage.created_at };
    const events = [{ type: "RUN_STARTED", threadId, runId }, { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } }, { type: "RUN_FINISHED", threadId, runId }];
    return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
  });
  await page.setViewportSize({ width: 1279, height: 1000 });
  await page.goto("/#/home");
  const home = page.getByRole("region", { name: "工作台", exact: true });
  const attachment = home.getByRole("button", { name: "添加资料" });
  await expect(attachment).toHaveText("");
  await expect(attachment).toHaveAttribute("title", "添加资料");
  await home.getByRole("textbox", { name: "工作台草稿" }).fill("请使用选中的模型回答");
  await home.getByRole("button", { name: /切换模型，当前 model-a/ }).click();
  await page.getByRole("option", { name: "model-b", exact: true }).click();
  const model = home.getByRole("button", { name: /切换模型，当前 model-b/ });
  await expect(model).toBeVisible();
  expect(writes.filter(path => path.startsWith("/conversations") || path === "/ag-ui")).toEqual([]);
  await expect(home.getByRole("textbox", { name: "工作台草稿" })).toHaveValue("请使用选中的模型回答");
  await page.locator(".creation-entry-form:visible").screenshot({ path: testInfo.outputPath("home-inline-model-desktop.png") });
  await page.setViewportSize({ width: 320, height: 740 });
  for (const control of [attachment, model, home.getByRole("button", { name: "联网搜索" }), home.getByRole("button", { name: "语音输入" }), home.getByRole("button", { name: "发送", exact: true })]) await expect(control).toBeInViewport({ ratio: 1 });
  await page.locator(".creation-entry-form:visible").screenshot({ path: testInfo.outputPath("home-inline-model-mobile.png") });
  await home.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page).toHaveURL(/#\/chat\/2$/);
  await expect.poll(() => requestModel).toBe("model-b");
  const frame = page.locator(".creation-entry-form:visible");
  await expect(frame.getByRole("button", { name: /切换模型，当前 model-b/ })).toBeVisible();
  await expect(frame.getByRole("button", { name: "添加资料" })).toHaveText("");
  const chatInput = frame.getByRole("textbox", { name: "输入消息" });
  await chatInput.fill("继续输入也不显示内框");
  await expect(chatInput).toBeFocused();
  await expect(chatInput).toHaveCSS("outline-width", "0px");
  await expect(chatInput).toHaveCSS("box-shadow", "none");
  await expect(frame).not.toHaveCSS("box-shadow", "none");
  expect(created.model_profile_id).toBe("model-b");
});

test("home web search stays visible and disabled when the service is unavailable", async ({ page }) => {
  await page.route("**/agent/capabilities", route => route.fulfill({ json: {
    configured: true, active_model_name: "mock-model", tools: [], web_research: { enabled: false, provider: "none" },
  } }));
  await page.goto("/#/home");
  const toggle = page.getByRole("region", { name: "工作台", exact: true }).getByRole("button", { name: "联网搜索" });
  await expect(toggle).toBeVisible();
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toHaveAttribute("title", "联网搜索服务未启用");
});

test("web search consent is explicit and persists only for the selected conversation", async ({ page }, testInfo) => {
  const requests: Array<{ threadId: string; webSearch: boolean }> = [];
  await page.addInitScript(() => localStorage.setItem("tuantuan-theme", "dark"));
  await page.setViewportSize({ width: 512, height: 850 });
  await page.route("**/ag-ui", async route => {
    const { threadId, runId, messages, forwardedProps } = route.request().postDataJSON();
    requests.push({ threadId, webSearch: forwardedProps.webSearch });
    const created_at = "2026-09-22T08:00:00Z";
    const userMessage = { id: requests.length * 2, role: "user", content: messages.at(-1).content, created_at };
    const assistantMessage = { id: userMessage.id + 1, role: "assistant", content: "这是模拟回复。", created_at };
    const events = [
      { type: "RUN_STARTED", threadId, runId },
      { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } },
      { type: "RUN_FINISHED", threadId, runId },
    ];
    return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
  });
  await page.goto("/#/chat/1");
  const toggle = page.getByRole("button", { name: "联网搜索", exact: true });
  async function send(content: string, threadId: string, webSearch: boolean) {
    await page.getByRole("textbox", { name: "输入消息" }).fill(content);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => requests.at(-1)).toEqual({ threadId, webSearch });
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  }
  await expect(toggle).toBeEnabled();
  await expect(toggle.locator(".composer-tool-label")).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await page.locator(".chat-composer").screenshot({ path: testInfo.outputPath("web-search-off.png") });
  await send("请查看最新资讯", "1", false);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(toggle).toHaveCSS("box-shadow", "none");
  await expect(toggle.locator("svg")).toHaveCSS("stroke-width", "2.75px");
  await page.locator(".chat-composer").screenshot({ path: testInfo.outputPath("web-search-on.png") });
  await send("查找公开研究资料", "1", true);
  await send("再核实另一条信息", "1", true);
  await page.getByRole("button", { name: "新建对话", exact: true }).click();
  await expect(page).toHaveURL(/#\/chat\/2$/);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await send("请总结背景", "2", false);
  await page.goto("/#/chat/1");
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await send("继续整理已有资料", "1", false);
  expect(requests).toHaveLength(5);
});

test("AI workspace keeps one reading axis and switches history rail by breakpoint", async ({ page }) => {
  const evidenceDir = process.env.CI ? resolve("..", "..", "output", "playwright") : resolve("..", "tmp", "playwright");
  await mkdir(evidenceDir, { recursive: true });
  await page.goto("/#/chat/1");
  await expect(page.getByRole("heading", { name: "今天，想完成什么？" })).toBeVisible();
  await expect(page.getByRole("button", { name: "联网搜索" })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: "搜索类别" })).toHaveCount(0);
  await page.getByRole("button", { name: "对话记录" }).click();

  for (const viewport of [
    { width: 960, height: 800, mode: "drawer" },
    { width: 1280, height: 820, mode: "rail" },
    { width: 1440, height: 900, mode: "rail" }
  ] as const) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const panel = page.locator(".conversation-history-panel");
    const main = page.locator(".chat-main");
    const composer = page.locator(".creation-entry-form:visible");
    const header = page.locator(".chat-session-header");

    await expect(panel).toBeVisible();
    await expect(panel).toHaveCSS("position", viewport.mode === "drawer" ? "absolute" : "relative");
    const [mainBox, composerBox, headerBox, panelBox] = await Promise.all([
      main.boundingBox(),
      composer.boundingBox(),
      header.boundingBox(),
      panel.boundingBox()
    ]);
    expect(mainBox).not.toBeNull();
    expect(composerBox).not.toBeNull();
    expect(headerBox).not.toBeNull();
    expect(panelBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height);
    if (viewport.mode === "rail") expect(composerBox!.x).toBeGreaterThan(panelBox!.x + panelBox!.width);
    await page.getByRole("button", { name: "对话记录", exact: true }).click({ trial: true });
    expect(headerBox!.x).toBeCloseTo(mainBox!.x, 0);
    expect(headerBox!.width).toBeCloseTo(mainBox!.width, 0);
    expect(composerBox!.width).toBeGreaterThanOrEqual(600);
    expect(composerBox!.width).toBeLessThanOrEqual(900);
    expect(composerBox!.x).toBeGreaterThanOrEqual(mainBox!.x + 15);
    expect(composerBox!.x + composerBox!.width).toBeLessThanOrEqual(mainBox!.x + mainBox!.width - 15);

    await page.screenshot({
      path: resolve(evidenceDir, `chat-workspace-${viewport.width}.png`),
      fullPage: true,
      animations: "disabled"
    });
    // Pixel baselines are macOS-specific. Linux still checks geometry and
    // interactions and emits the same screenshots for review.
    if (process.platform === "darwin") {
      // Collect every breakpoint's diff in one run; any mismatch still fails
      // the test and the required CI gate.
      await expect.soft(page).toHaveScreenshot(`chat-workspace-${viewport.width}.png`, {
        animations: "disabled",
        maxDiffPixelRatio: 0.01
      });
    }
  }
});

test("keyboard leaves the account menu and returns focus after closing history dialogs", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 800 });
  await page.goto("/#/chat/1");
  const account = page.getByRole("button", { name: "账号菜单" });
  const accountMenu = page.getByRole("menu", { name: "账号菜单" });
  await expect(page.getByRole("textbox", { name: "输入消息" })).toBeFocused();
  await account.press("ArrowDown");
  await expect(accountMenu.getByRole("menuitem", { name: "我的文件" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(accountMenu.getByRole("menuitem", { name: "账号与安全" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(accountMenu).toBeHidden();
  await expect(account).toHaveAttribute("aria-expanded", "false");

  await page.getByRole("button", { name: "对话记录", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "对话记录" });
  const trigger = panel.getByRole("button", { name: "资料研究 的更多操作" });
  const menu = panel.getByRole("menu", { name: "资料研究 的操作" });
  await trigger.press("ArrowDown");
  const rename = menu.getByRole("menuitem", { name: "重命名" });
  await expect(rename).toBeFocused();
  const [panelBox, menuBox] = await Promise.all([panel.boundingBox(), menu.boundingBox()]);
  expect(menuBox!.x).toBeGreaterThanOrEqual(panelBox!.x);
  expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(panel).toBeVisible();
  await expect(trigger).toBeFocused();

  await trigger.press("ArrowDown");
  await expect(rename).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "重命名对话" });
  const title = dialog.getByRole("textbox", { name: "对话名称" });
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("资料研究");
  const evidenceDir = process.env.CI ? resolve("..", "..", "output", "playwright") : resolve("..", "tmp", "playwright");
  await mkdir(evidenceDir, { recursive: true });
  await page.screenshot({ path: resolve(evidenceDir, "shadcn-history-rename.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(panel).toBeVisible();
  await expect(trigger).toBeFocused();

  await trigger.click();
  await menu.getByRole("menuitem", { name: "删除" }).click();
  const alert = page.getByRole("alertdialog", { name: "删除对话" });
  const cancel = alert.getByRole("button", { name: "取消" });
  await expect(cancel).toBeFocused();
  await cancel.click();
  await expect(alert).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("history stays open below the toolbar when a conversation is deleted", async ({ page }) => {
  const remaining = { ...conversation, id: 3, title: "保留的对话" };
  let conversations = [conversation, anotherConversation, remaining];
  await page.route("http://127.0.0.1:4173/conversations", route => route.fulfill({ json: conversations }));
  await page.route(/\/conversations\/[12]$/, async route => {
    if (route.request().method() !== "DELETE") return route.fallback();
    const id = Number(route.request().url().split("/").at(-1));
    conversations = conversations.filter(item => item.id !== id);
    await route.fulfill({ json: { next_conversation: remaining } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/chat/1");
  const toolbar = page.locator(".chat-session-header");
  const toggle = toolbar.getByRole("button", { name: "对话记录", exact: true });
  await toggle.click();
  const panel = page.getByRole("dialog", { name: "对话记录" });
  await expect(panel).toBeVisible();
  const [toolbarBox, panelBox] = await Promise.all([toolbar.boundingBox(), panel.boundingBox()]);
  expect(panelBox!.y).toBeGreaterThanOrEqual(toolbarBox!.y + toolbarBox!.height);

  for (const target of [anotherConversation, conversation]) {
    const actions = panel.getByRole("button", { name: `${target.title} 的更多操作` });
    await actions.click();
    await panel.getByRole("menuitem", { name: "删除" }).click();
    const confirmation = page.getByRole("alertdialog", { name: "删除对话" });
    await confirmation.getByRole("button", { name: "删除", exact: true }).click();
    await expect(confirmation).toBeHidden();
    await expect(panel).toBeVisible();
    await expect(actions).toHaveCount(0);
    await expect(panel.getByTitle(target.id === conversation.id ? remaining.title : conversation.title)).toHaveAttribute("aria-current", "page");
  }

  await toggle.click();
  await expect(panel).toBeHidden();
});

test("scrolling a conversation out of the history list closes its menu", async ({ page }) => {
  await page.route("http://127.0.0.1:4173/conversations", (route) => route.fulfill({
    json: [conversation, ...Array.from({ length: 30 }, (_, index) => ({
      ...conversation, id: index + 2, title: `历史对话 ${index + 2}`
    }))]
  }));
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto("/#/chat/1");
  await page.getByRole("button", { name: "对话记录", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "对话记录" });
  const trigger = panel.getByRole("button", { name: "资料研究 的更多操作" });
  const list = panel.locator(".conversation-history-list");
  await trigger.click();
  await expect(panel.getByRole("menu")).toBeVisible();
  await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(panel.getByRole("menu")).toBeHidden();
});

test("retired career routes are not recognized and open home", async ({ page }) => {
  for (const legacyRoute of ["/#/opportunities", "/#/interview-prep", "/#/knowledge/experience-1/experience-1-skill-fastapi"]) {
    await page.goto(legacyRoute);
    await expect(page).toHaveURL(/#\/home$/);
    await expect(page.getByRole("region", { name: "团团首页" })).toBeVisible();
  }
  await expect(page.getByText("职位机会", { exact: true })).toHaveCount(0);
});


test("the creation homepage fills inspiration into the single workbench draft", async ({ page }, testInfo) => {
  const sizes = ["auto", "1536x1024", "768x512", "1024x1536"];
  await page.addInitScript(() => localStorage.setItem("tuantuan-theme", "dark"));
  await page.route("**/projects", route => route.fulfill({ json: { items: [
    { id: "game-ui", name: "游戏 UI 设计", status: "active" },
    { id: "archived", name: "已归档项目", status: "archived" },
  ] } }));
  await page.route("**/image-studio/options", route => route.fulfill({ json: {
    default_profile_id: "skill-image", models: [{ id: "skill-image", name: "Fixture Image", sizes }],
  } }));
  await page.route("**/agent/model-selection/preview", route => route.fulfill({ json: {
    ...imageSkillPreview, selection: { ...imageSkillPreview.selection, sizes },
  } }));
  const writes: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path !== "/agent/model-selection/preview") writes.push(path);
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/home");
  const entry = page.getByRole("region", { name: "工作台" });
  const inspiration = entry.getByRole("region", { name: "探索创作灵感" });
  const recordsTrigger = page.getByRole("button", { name: "记录", exact: true });
  await expect(entry.getByRole("group", { name: "创作方式" })).toHaveCount(0);
  const shortcuts = entry.getByRole("group", { name: "创作快捷入口" });
  await expect(recordsTrigger).toBeInViewport();
  await expect(entry.getByRole("heading", { name: "继续工作" })).toHaveCount(0);
  await expect(inspiration.getByRole("article")).toHaveCount(6);
  await expect(inspiration.locator("img")).toHaveCount(6);
  await expect(inspiration.getByRole("article").last()).toBeInViewport({ ratio: 1 });
  await expect.poll(() => inspiration.locator("img").evaluateAll(images =>
    images.every(image => (image as HTMLImageElement).naturalWidth > 0))).toBe(true);
  const firstInspiration = inspiration.getByRole("button", { name: /^预览提示词：/ }).first();
  await expect(firstInspiration).toBeVisible();
  const remix = inspiration.getByRole("button", { name: /^做同款：/ }).first();
  await firstInspiration.focus();
  await expect(remix).toHaveCSS("opacity", "1");
  await page.keyboard.press("Tab");
  await expect(remix).toBeFocused();
  const draft = entry.getByRole("textbox", { name: "工作台草稿" });
  const initialHeight = await draft.evaluate(element => element.getBoundingClientRect().height);
  const multilinePrompt = "一座面朝大海的灯塔\n清晨薄雾\n远处有帆船\n用低饱和色表现光线";
  await draft.fill(multilinePrompt);
  await expect.poll(() => draft.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThan(initialHeight);
  await entry.locator("form").screenshot({ path: testInfo.outputPath("creation-composer-focused.png"), animations: "disabled" });
  await draft.press("End");
  await draft.press("Shift+Enter");
  await expect(draft).toHaveValue(`${multilinePrompt}\n`);
  await expect(page).toHaveURL(/#\/home$/);
  await draft.fill(Array.from({ length: 20 }, () => "灯塔").join("\n"));
  await expect.poll(() => draft.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await draft.fill("");
  await draft.blur();
  await expect.poll(() => draft.evaluate(element => element.getBoundingClientRect().height)).toBe(initialHeight);
  await entry.locator("form").screenshot({ path: testInfo.outputPath("creation-composer.png"), animations: "disabled" });
  await page.screenshot({ path: testInfo.outputPath("creation-home-dark.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("navigation", { name: "移动端主导航" })
    .getByRole("link", { name: "对话", exact: true })).toBeInViewport();
  await expect(entry.getByRole("button", { name: "添加资料", exact: true })).toBeInViewport();
  await expect(entry.getByRole("button", { name: "发送" })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("creation-home-mobile-dark.png"), animations: "disabled" });
  await firstInspiration.click({ trial: true });
  await draft.scrollIntoViewIfNeeded();
  await page.setViewportSize({ width: 1440, height: 900 });

  const sidebar = page.locator("aside.sidebar");
  await sidebar.getByRole("button", { name: "收起侧边栏" }).click();
  const expand = sidebar.getByRole("button", { name: "展开侧边栏" });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(72);
  await expect(sidebar.getByRole("link", { name: "对话", exact: true })).toBeInViewport();
  await expect(sidebar.getByRole("link", { name: "设置", exact: true })).toBeInViewport();
  await expect(entry.getByRole("button", { name: "语音输入", exact: true })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("creation-home-sidebar-collapsed.png"), animations: "disabled" });
  await expand.press("Enter");
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(176);
  await sidebar.getByRole("link", { name: "我的作品", exact: true }).click();
  await expect(page).toHaveURL(/#\/works$/);
  await page.goBack();
  await expect(recordsTrigger).toBeInViewport();

  await expect(shortcuts.getByRole("button", { name: "文档" })).toHaveCount(0);
  await inspiration.getByRole("button", { name: "更多灵感" }).click();
  await expect(inspiration.locator("img")).toHaveCount(16);
  await inspiration.getByRole("button", { name: "预览提示词：鼠尾草精华大片" }).click();
  const preview = page.getByRole("dialog", { name: "鼠尾草精华大片" });
  await expect(preview.getByRole("img", { name: "鼠尾草精华大片" })).toBeVisible();
  await expect(page.getByLabel("工作台草稿", { exact: true })).toHaveValue("");
  await preview.getByRole("button", { name: "查看原图" }).click();
  await expect(preview.getByRole("button", { name: "退出大图" })).toBeVisible();
  await page.keyboard.press("Escape");
  await preview.getByRole("button", { name: "查看作品：寻宝人的行囊" }).click();
  await page.getByRole("button", { name: "上一张", exact: true }).click();
  await preview.getByRole("button", { name: "下一张" }).click();
  await expect(page.getByRole("dialog", { name: "寻宝人的行囊" })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await preview.getByRole("button", { name: "做同款" }).click();
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue(/鼠尾草绿磨砂滴管瓶/);
  await expect(entry.getByRole("combobox")).toHaveCount(0);
  await shortcuts.getByRole("button", { name: "智能体" }).click();
  await expect(page).toHaveURL(/#\/skills$/);
  // 灵感只填入草稿，不会自动发送。
  expect(writes).toEqual([]);
});

test("image mode follows the remix draft into chat and can be switched off", async ({ page }) => {
  await mockSkillCenter(page);
  await page.route("**/image-studio/options", route => route.fulfill({ json: {
    default_profile_id: "art", models: [{ id: "art", name: "图片测试模型", sizes: [] }],
  } }));
  const requests: Array<{ skill: string | null; text: string }> = [];
  await page.route("**/ag-ui", route => {
    const { threadId, runId, messages, forwardedProps } = route.request().postDataJSON();
    const content = messages.at(-1).content;
    requests.push({ skill: forwardedProps.skillId, text: content });
    const userMessage = { id: requests.length * 2, role: "user", content, created_at: "2026-09-22T08:00:00Z" };
    const assistantMessage = { ...userMessage, id: userMessage.id + 1, role: "assistant", content: "已收到" };
    const events = [{ type: "RUN_STARTED", threadId, runId }, { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } }, { type: "RUN_FINISHED", threadId, runId }];
    return route.fulfill({ contentType: "text/event-stream", body: events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") });
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("/#/home");
  await button("更多灵感").click();
  await button("预览提示词：寻宝人的行囊").hover();
  await button("做同款：寻宝人的行囊").click();
  const draft = page.getByLabel("工作台草稿", { exact: true });
  await expect(draft).toHaveValue(/^为一款轻冒险游戏做一组 3D 道具展示/);
  const prompt = await draft.inputValue();
  await expect(button("图片生成")).toHaveCount(0);
  await expect(button("发送")).toBeEnabled();
  await expect(page.getByText("图片测试模型", { exact: true })).toHaveCount(0);
  await expect(button("技能")).toHaveAttribute("data-selected", "true");
  expect(requests).toEqual([]);
  await button("发送").click();
  await expect.poll(() => requests).toEqual([{ skill: "imagegen", text: prompt }]);
  const input = page.getByRole("textbox", { name: "输入消息", exact: true });
  await expect(page.getByText("图片生成", { exact: true })).toHaveCount(0);
  await button("技能").click();
  await expect(button("生图与改图")).toHaveAttribute("aria-pressed", "true");
  await button("生图与改图").click();
  await input.fill("整理一份清单");
  await button("发送").click();
  await expect.poll(() => requests[1]).toEqual({ skill: null, text: "整理一份清单" });
  await expect(button("图片生成")).toHaveCount(0);
  await button("技能").click();
  await button("生图与改图").click();
  await input.fill("清晨的港口");
  await button("发送").click();
  await expect.poll(() => requests[2]).toEqual({ skill: "imagegen", text: "清晨的港口" });
});

test("home voice input edits the workbench draft and finishes before sending", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async () => {
      const context = new AudioContext({ sampleRate: 16_000 });
      await context.resume();
      const destination = context.createMediaStreamDestination();
      const oscillator = context.createOscillator();
      oscillator.connect(destination);
      oscillator.start();
      const track = destination.stream.getTracks()[0];
      const stop = track.stop.bind(track);
      track.stop = () => { stop(); void context.close(); };
      return destination.stream;
    } });
  });
  await page.route("**/speech/prepare", route => route.fulfill({ json: { state: "ready", error: "" } }));
  let sessions = 0;
  const closed: string[] = [];
  let pendingAudio = false;
  let releaseAudio!: () => void;
  const audioGate = new Promise<void>(resolve => { releaseAudio = resolve; });
  await page.route("**/speech/sessions", route => route.fulfill({ json: { id: `home-${++sessions}` } }));
  await page.route(/\/speech\/sessions\/home-\d+\/audio\?/, async route => {
    const url = route.request().url();
    if (url.includes("/home-3/")) {
      pendingAudio = true;
      await audioGate;
      return route.fulfill({ json: { updates: [{ segmentId: 0, revision: 1, text: "最后", final: false }] } });
    }
    const imageSession = url.includes("/home-1/");
    return route.fulfill({ json: { updates: [{ segmentId: 0, revision: 1, text: imageSession ? "晚霞" : "会议纪要", final: true }] } });
  });
  await page.route(/\/speech\/sessions\/home-[123]\/finish\?/, route => {
    const url = new URL(route.request().url());
    const id = url.pathname.split("/")[3];
    expect(Number(url.searchParams.get("sequence"))).toBeGreaterThan(0);
    closed.push(id);
    const updates = id === "home-3" ? [{ segmentId: 0, revision: 2, text: "最后一句。", final: true }] : [];
    return route.fulfill({ json: { updates } });
  });
  await page.route(/\/speech\/sessions\/home-\d+$/, route => {
    expect(route.request().method()).toBe("DELETE");
    closed.push(new URL(route.request().url()).pathname.split("/").pop()!);
    return route.fulfill({ json: { closed: true } });
  });
  await page.route("**/ag-ui", route => {
    const { threadId, runId, messages } = route.request().postDataJSON();
    const userMessage = { id: 101, role: "user", content: messages.at(-1).content, created_at: "2026-09-22T08:00:00Z" };
    const assistantMessage = { id: 102, role: "assistant", content: "已收到。", created_at: userMessage.created_at };
    const events = [{ type: "RUN_STARTED", threadId, runId }, { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } }, { type: "RUN_FINISHED", threadId, runId }];
    return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
  });
  const writes: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && !path.startsWith("/speech/") && path !== "/agent/model-selection/preview") writes.push(path);
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/home");
  const entry = page.getByRole("region", { name: "工作台" });
  const mic = entry.getByRole("button", { name: "语音输入", exact: true });
  const stop = entry.getByRole("button", { name: "停止语音输入", exact: true });
  const draft = entry.getByRole("textbox", { name: "工作台草稿" });
  await draft.fill("画面：海边");
  await draft.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(3, 3));
  await expect(mic).toBeInViewport();
  await mic.click();
  await expect(stop).toHaveAttribute("aria-pressed", "true");
  await expect(draft).toHaveValue("画面：晚霞海边");
  await stop.click();
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => closed).toEqual(["home-1"]);

  await draft.fill("请整理");
  await mic.click();
  await expect(draft).toHaveValue("请整理会议纪要");
  await stop.click();
  await expect.poll(() => closed).toEqual(["home-1", "home-2"]);

  await draft.fill("海报：");
  await mic.click();
  try {
    await expect.poll(() => pendingAudio).toBe(true);
    await entry.getByRole("button", { name: "发送" }).click();
    await expect(entry.getByText("正在完成转写…")).toBeVisible();
    await expect(page).toHaveURL(/#\/home$/);
  } finally {
    releaseAudio();
  }
  // 转写完成后直接把最终文字发进对话。
  await expect(page.locator(".chat-thread:visible").getByText("海报：最后一句。", { exact: true }).first()).toBeVisible();
  expect(closed).toEqual(["home-1", "home-2", "home-3"]);
  await expect.poll(() => writes).toEqual(["/conversations", "/ag-ui"]);
});

test("home restores the workbench draft after refresh", async ({ page }) => {
  await page.goto("/#/home");
  const entry = page.getByRole("region", { name: "工作台" });
  const draft = entry.getByRole("textbox", { name: "工作台草稿" });
  await draft.fill("海边夜景");
  await page.reload();
  await expect(draft).toHaveValue("海边夜景");
  await expect(entry.getByRole("combobox")).toHaveCount(0);
});

test("the unified entry sends chat and image requests from one input", async ({ page }) => {
  const writes: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    // Model selection preview is read-only, even though it uses POST.
    if (path !== "/agent/model-selection/preview" && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) writes.push(path);
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/home");
  const entry = page.getByRole("region", { name: "工作台" });
  await expect(entry.getByRole("group", { name: "创作方式" })).toHaveCount(0);
  await entry.getByRole("textbox", { name: "工作台草稿" }).fill("整理调研结果");
  expect(writes).toEqual([]);
  const screenshots = resolve("..", "tmp", "v2-creation-entry");
  await mkdir(screenshots, { recursive: true });
  await page.screenshot({ path: resolve(screenshots, "mobile.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: resolve(screenshots, "desktop.png"), animations: "disabled" });
  await entry.getByRole("button", { name: "发送" }).click();
  // 发送后直接进入对话并发起运行，不再停在第二个输入框里等待确认。
  await expect.poll(() => writes).toEqual(["/conversations", "/ag-ui"]);
  await expect(page).toHaveURL(/#\/chat\/\d+$/);
});

test("home keeps draft files and uploads only on request", async ({ page }, testInfo) => {
  const writes: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path !== "/agent/model-selection/preview") writes.push(path);
  });
  const attachment = { id: "draft-note", kind: "document", original_filename: "资料.md", parse_status: "parsed" };
  let attempts = 0;
  await page.route("**/attachments", route => {
    expect(route.request().postDataBuffer()?.toString()).toContain('name="conversation_id"\r\n\r\n2');
    if (++attempts === 1) return route.fulfill({ status: 400, json: { detail: "测试上传失败" } });
    return route.fulfill({ json: attachment });
  });
  await page.route("**/attachments/draft-note/parse", route => route.fulfill({ json: attachment }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/home");
  const entry = page.getByRole("region", { name: "工作台" });
  await expect(entry.getByRole("button", { name: "添加资料", exact: true })).toBeVisible();
  await entry.locator('input[type="file"]').setInputFiles([
    { name: "资料.md", mimeType: "text/markdown", buffer: Buffer.from("# 测试资料") },
    { name: "不支持.exe", mimeType: "application/octet-stream", buffer: Buffer.from("invalid") },
  ]);
  await expect(entry.getByRole("alert")).toContainText("不支持的文件未添加");
  await entry.getByRole("textbox", { name: "工作台草稿" }).fill("整理这份资料");
  expect(writes).toEqual([]);
  await expect(entry.getByRole("list", { name: "对话草稿附件" })).toContainText("资料.md");
  const screenshot = testInfo.outputPath("creation-draft-attachments.png");
  await page.screenshot({ path: screenshot, animations: "disabled" });
  await testInfo.attach("首页附件草稿", { path: screenshot, contentType: "image/png" });
  await entry.getByRole("button", { name: "发送" }).click();
  const editor = page.getByRole("textbox", { name: "输入消息" });
  await expect(editor).toHaveText("整理这份资料");
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
  await editor.press("Enter");
  await expect(editor).toHaveText("整理这份资料");
  const upload = page.getByRole("button", { name: "上传 资料.md" });
  await expect(upload).toBeVisible();
  expect(writes).toEqual(["/conversations"]);
  await upload.click();
  await expect(page.getByText("测试上传失败", { exact: true })).toBeVisible();
  await expect(upload).toBeEnabled();
  await upload.click();
  await expect(page.getByRole("button", { name: "预览 资料.md" })).toBeVisible();
  await expect(upload).toHaveCount(0);
  await expect(editor).toHaveText("整理这份资料");
  expect(writes).toEqual(["/conversations", "/attachments", "/attachments", "/attachments/draft-note/parse"]);
});

test("home recommendations fill complete rows as the viewport changes", async ({ page }) => {
  await page.setViewportSize({ width: 1239, height: 900 });
  await page.goto("/#/home");
  const cards = page.locator(".creation-inspiration article");
  await expect(cards).toHaveCount(6);
  const first = await cards.first().getAttribute("data-work");
  for (const [width, height, count] of [[1239, 1100, 9], [1239, 1261, 12], [375, 1261, 8], [1239, 900, 6]]) {
    await page.setViewportSize({ width, height });
    await expect(cards).toHaveCount(count);
    await expect(cards.first()).toHaveAttribute("data-work", first!);
    expect(await cards.last().evaluate(card => card.getBoundingClientRect().bottom)).toBeLessThanOrEqual(height);
  }

  await page.setViewportSize({ width: 375, height: 1261 });
  await expect(cards).toHaveCount(8);
  const before = await cards.evaluateAll(items => items.map(item => item.getAttribute("data-work")));
  await page.getByRole("button", { name: "换一换" }).press("Enter");
  const after = await cards.evaluateAll(items => items.map(item => item.getAttribute("data-work")));
  expect(new Set([...before, ...after]).size).toBe(16);
  await cards.last().getByRole("button", { name: /^预览提示词：/ }).press("Enter");
  await expect(page.getByRole("dialog").getByText("8/8", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("home and library use current sources and stay usable on narrow screens", async ({ page }) => {
  for (const width of [375, 960, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/#/dashboard");
    await expect(page.getByRole("heading", { name: "让想法成为现实", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "最新资讯" })).toHaveCount(0);
    await page.getByRole("button", { name: "资讯", exact: true }).press("Enter");
    await page.getByRole("button", { name: "查看完整资讯" }).click();
    const aiTab = page.getByRole("tab", { name: /AI 动态/ });
    await aiTab.click();
    await expect(page.getByRole("heading", { name: "模型动态", exact: true })).toBeVisible();
    await aiTab.press("ArrowRight");
    await expect(page.getByRole("tab", { name: "技术热榜" })).toBeFocused();
    await expect(page.getByRole("heading", { name: "GitHub 热榜", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByRole("button", { name: "返回创作" }).click();
    await expect(page.locator(".creation-inspiration article img")).toHaveCount(6);
    await page.goto("/#/files");
    await expect(page.getByRole("table", { name: "文件列表" })).toBeVisible();
    await expect(page.getByRole("button", { name: "操作 读书笔记" })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "我的文件类型" })).toHaveText("全部图像文档视频");
    await expect(page.getByRole("textbox", { name: "搜索文件名或内容" })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: resolve("..", "..", "output", "playwright", `library-${width}.png`), fullPage: true });
  }
});


test("composer glow preserves typing and respects reduced motion", async ({ page }, testInfo) => {
  await mockCurrentProduct(page);
  for (const theme of ["light", "dark"]) {
    await page.addInitScript(value => localStorage.setItem("tuantuan-theme", value), theme);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setViewportSize({ width: 855, height: 800 });
    await page.goto("/#/home");
    await page.reload();
    const input = page.getByRole("textbox", { name: "工作台草稿" });
    await expect(input).toBeVisible();
    const form = page.locator(".creation-entry-form").filter({ has: input });
    await page.getByRole("heading", { name: "让想法成为现实" }).click();
    await expect.poll(() => form.evaluate(element => getComputedStyle(element, "::before").opacity)).toBe("0.85");
    const beforeFocus = await form.boundingBox();
    await form.screenshot({ path: testInfo.outputPath(`composer-idle-${theme}.png`) });
    await input.fill("整理今天的创作灵感");
    await expect(input).toHaveValue("整理今天的创作灵感");
    await expect.poll(() => form.evaluate(element => getComputedStyle(element, "::before").opacity)).toBe("1");
    expect(await form.boundingBox()).toEqual(beforeFocus);
    await expect.poll(() => form.evaluate(element => getComputedStyle(element, "::before").animationName)).toBe("creation-border-glow");
    expect(await form.evaluate(element => getComputedStyle(element, "::before").pointerEvents)).toBe("none");
    await form.screenshot({ path: testInfo.outputPath(`composer-glow-${theme}.png`) });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => form.evaluate(element => getComputedStyle(element, "::before").animationName)).toBe("none");
    await expect(input).toHaveValue("整理今天的创作灵感");
  }
});

test("home toolbar stays in one row on a fresh page", async ({ page }, testInfo) => {
  await mockCurrentProduct(page);
  for (const width of [1338, 855, 821, 820, 768, 390]) {
    await page.setViewportSize({ width, height: 600 });
    await page.goto("/#/home");
    await page.reload();
    const toolbar = page.locator(".home-content > .app-topbar");
    const search = toolbar.getByRole("button", { name: "全局搜索", exact: true });
    await expect(search).toBeVisible();
    const boxes = await Promise.all([
      toolbar.boundingBox(), search.boundingBox(),
      toolbar.getByRole("button", { name: "任务中心", exact: true }).boundingBox(),
      toolbar.getByRole("button", { name: "记录", exact: true }).boundingBox(),
    ]);
    const [header, ...buttons] = boxes.map(box => {
      expect(box).not.toBeNull();
      return box!;
    });
    const content = await page.locator(".home-content").boundingBox();
    expect(header.y).toBeGreaterThanOrEqual(content!.y + 12);
    expect(header.x + header.width).toBeLessThanOrEqual(width - 16);
    for (const button of buttons) {
      expect(button.y).toBeGreaterThanOrEqual(Math.max(0, header.y));
      expect(button.y + button.height).toBeLessThanOrEqual(header.y + header.height + 1);
      expect(Math.abs(button.y + button.height / 2 - (header.y + header.height / 2))).toBeLessThanOrEqual(1);
    }
    expect(buttons[0].x + buttons[0].width).toBeLessThanOrEqual(buttons[1].x);
    expect(buttons[1].x + buttons[1].width).toBeLessThanOrEqual(buttons[2].x);
    await page.evaluate(() => window.scrollTo(0, 120));
    await expect.poll(async () => (await toolbar.boundingBox())!.y).toBeLessThan(header.y);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(async () => (await toolbar.boundingBox())!.y).toBe(header.y);
    if (width === 855) await page.screenshot({ path: testInfo.outputPath("home-toolbar-narrow.png") });
    if (width === 1338) await toolbar.screenshot({ path: testInfo.outputPath("home-toolbar.png") });
  }
});
