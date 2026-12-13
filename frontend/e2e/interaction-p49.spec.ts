import { expect, seedFirstRunDone, test } from "./test-fixtures";

for (const width of [1360, 390]) {
  test(`restores gallery and file browsing on route changes at ${width}px`, async ({ page, baseURL }) => {
    const email = "reader@local.test";
    const mobile = width === 390;
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ reducedMotion: mobile ? "reduce" : "no-preference" });
    await seedFirstRunDone(page, email);
    if (mobile) await page.addInitScript(key => localStorage.setItem(key, "dark"), "tuantuan-home-theme:" + email);

    const time = "2026-12-12T08:00:00Z";
    const records = Array.from({ length: 48 }, (_, index) => ({
      kind: "presentation", id: String(index), title: "旅行计划 " + index,
      status: "succeeded", updated_at: time, conversation_id: index + 1
    }));
    const sources = [{
      id: 1, title: "旅行计划.pdf", original_filename: "旅行计划.pdf", source_kind: "upload", mime_type: "application/pdf",
      source_uri: "", privacy_mode: "redacted", created_at: time, updated_at: time, enabled: true, parse_status: "ready", character_count: 42
    }];
    const responses: Record<string, unknown> = {
      "/auth/me": { session_id: "reader-fixture", expires_at: 2100000000, user: { id: 1, email, display_name: "读者", has_avatar: false } },
      "/system/database-status": { status: "ready", schema_version: 31, required_schema_version: 31 },
      "/agent/capabilities": { configured: true, tools: [], web_research: { enabled: false } },
      "/library": { profile: { name: "", privacy_mode: "redacted" }, facts: [], folders: [], collections: [], sources },
      "/library/sources": sources
    };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const requests: string[] = [];
    let taskReads = 0;
    await page.route(baseURL + "/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/" || path.startsWith("/assets/") || /\.[a-z0-9]+$/i.test(path)) return route.continue();
      if (["/image-studio/works", "/image-studio/history", "/works/final", "/creation-records"].includes(path)) {
        requests.push(path);
        await pending;
        return route.fulfill({ json: { items: path === "/creation-records" ? records : [], has_more: false } });
      }
      if (path === "/task-center") {
        taskReads += 1;
        if (taskReads === 2) return route.fulfill({ status: 503, json: {} });
        return route.fulfill({ json: { items: [{
          kind: "image", id: "photo", title: "杭州日落", status: taskReads === 1 ? "running" : "completed",
          notification_key: "photo", updated_at: time, source: { kind: "image", id: "photo" }
        }], has_more: false } });
      }
      return path in responses ? route.fulfill({ json: responses[path] }) : route.fulfill({ status: 404, json: {} });
    });
    const visit = (path: string) => page.evaluate(value => { location.hash = value; }, path);
    await page.goto("/#/works");
    const sidebar = page.locator(".sidebar.context-navigation");
    const grip = page.getByRole("separator", { name: "侧边栏宽度" });
    if (!mobile) {
      await page.setViewportSize({ width: 960, height: 800 });
      await expect(sidebar).toHaveClass(/collapsed/);
      await page.setViewportSize({ width, height: 800 });
      await expect(grip).toBeVisible();
      await grip.press("ArrowRight");
      await expect(sidebar).toHaveCSS("width", "184px");
      const bounds = (await grip.boundingBox())!;
      await page.mouse.move(bounds.x + 3, bounds.y + 100);
      await page.mouse.down();
      await page.mouse.move(bounds.x + 3 + 66, bounds.y + 100, { steps: 5 });
      await page.mouse.up();
      await expect(grip).toHaveAttribute("aria-valuenow", "250");
      await expect(sidebar).toHaveCSS("width", "250px");
      await page.getByRole("button", { name: "收起侧边栏" }).click();
      const content = page.locator(".app-shell > .content");
      await expect(content).toHaveCSS("margin-left", "72px");
      const link = page.getByRole("link", { name: "我的作品" });
      await link.hover();
      await expect(sidebar).toHaveAttribute("data-floating", "true");
      await expect(content).toHaveCSS("margin-left", "72px");
      await page.keyboard.press("Escape");
      await expect(sidebar).toHaveClass(/collapsed/);
      await page.mouse.move(800, 300);
      await page.keyboard.press("Tab");
      await link.focus();
      await expect(sidebar).toHaveAttribute("data-floating", "true");
      await page.keyboard.press("Escape");
      await expect(sidebar).toHaveClass(/collapsed/);
      await page.getByRole("button", { name: "展开侧边栏" }).click();
      await expect(content).toHaveCSS("margin-left", "250px");
    }
    if (mobile) await expect(grip).toHaveCount(0);
    const filter = page.getByRole("button", { name: "演示文稿", exact: true });
    const refresh = page.getByRole("button", { name: "刷新作品" });
    await filter.focus();
    await page.keyboard.press("Enter");
    await expect(refresh).toBeDisabled();
    const placeholder = page.locator('.studio-scroll .page-loading-skeleton i').first();
    await expect(placeholder).toHaveCSS("animation-name", mobile ? "none" : "skeleton-pass");
    release();
    await expect(refresh).toBeEnabled();
    await page.keyboard.press("Tab");
    await expect(refresh).toBeFocused();
    await page.getByRole("button", { name: "加载更多作品" }).click();
    const cards = page.locator(".studio-card");
    await expect(cards).toHaveCount(48);
    const scroll = page.locator(".studio-scroll");
    await scroll.evaluate(el => new Promise<void>(resolve => {
      el.addEventListener("scroll", () => resolve(), { once: true });
      el.scrollTop = 680;
    }));
    await visit("/settings/appearance");
    await expect(page.getByText("当前使用").first()).toBeVisible();
    await page.goBack();
    await expect(filter).toHaveAttribute("aria-pressed", "true");
    await expect(cards).toHaveCount(48);
    await expect(page.locator(".app-shell > .content")).toHaveAttribute("data-direction", "back");
    await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBe(680);
    expect(requests).toHaveLength(4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await refresh.click();
    await expect(refresh).toBeEnabled();
    expect(requests).toHaveLength(8);

    await visit("/files");
    await page.getByRole("button", { name: "文件更多选项" }).click();
    await page.getByRole("button", { name: "搜索与筛选" }).click();
    const search = page.getByLabel("搜索文件名或内容");
    await search.fill("旅行");
    await page.getByRole("button", { name: "网格视图" }).click();
    await visit("/works");
    await expect(filter).toBeVisible();
    await page.goBack();
    await expect(search).toHaveValue("旅行");
    await page.reload();
    await expect(search).toHaveValue("旅行");
    await expect(page.getByRole("button", { name: "网格视图" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("旅行计划.pdf", { exact: true }).first()).toBeVisible();
    await visit("/works");
    await page.getByRole("button", { name: "任务中心" }).click();
    await page.getByRole("button", { name: "关注进度" }).click();
    await expect(page.getByText("杭州日落 · 运行中")).toBeVisible();
    if (mobile) {
      const stack = (await page.getByLabel("操作提示").boundingBox())!;
      expect(stack.y).toBeGreaterThan(400);
      expect(stack.x + stack.width).toBeLessThanOrEqual(width);
    }
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await expect(page.getByText("杭州日落 · 已完成")).toBeVisible({ timeout: 8000 });
    await page.getByRole("button", { name: "查看结果" }).click();
    await expect(page).toHaveURL(/images.*photo/);
    expect(taskReads).toBe(3);
    if (!mobile) {
      await page.reload();
      await expect(sidebar).toHaveCSS("width", "250px");
    }
  });
}
