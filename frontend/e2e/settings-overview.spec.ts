import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "./test-fixtures";
import { defaultAgentSettings } from "../src/constants";

for (const theme of ["light", "dark"] as const) {
  test(`settings open on general and switch sections across breakpoints in ${theme}`, async ({ page }) => {
    await page.addInitScript(value => {
      sessionStorage.setItem("tuantuan-auth-token", "settings-e2e-token");
      localStorage.setItem("tuantuan-theme", value);
    }, theme);
    const responses: Record<string, unknown> = {
      "/auth/me": { user: { id: 1, email: "settings.reader.with.a.long.address@local.test", display_name: "", has_avatar: false } },
      "/system/database-status": { status: "ready", schema_version: 31, required_schema_version: 31 },
      "/library": { profile: { name: "", privacy_mode: "redacted" }, facts: [], sources: [], folders: [], collections: [] },
      "/agent/settings": { ...defaultAgentSettings, model_name: "example-model-with-a-long-name", api_key_configured: true },
      "/agent/kernels": { choices: [{ id: "tuantuan", name: "团团内核", available: true, reason: "" }], default_kernel: "tuantuan" },
      "/agent/capabilities": { configured: true, active_model_name: "example-model-with-a-long-name", tools: [] },
      "/agent/model-connections": { connections: [], profiles: [], default_profile_id: null },
      "/attachments/config": { storage: "local", vision_enabled: false, checks: [] },
      "/conversations": [],
      "/chat/messages": [],
      "/agent/runs/current": { run: null },
      "/channels/weixin": { connected: false, enabled: false, error: "" }
    };
    await page.route("http://127.0.0.1:4173/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/" || path.startsWith("/assets/") || /\.[a-z0-9]+$/i.test(path)) return route.continue();
      return path in responses
        ? route.fulfill({ json: responses[path] })
        : route.fulfill({ status: 404, json: { detail: `Unhandled settings test route: ${path}` } });
    });
    const output = resolve("..", "output", "settings-overview");
    await mkdir(output, { recursive: true });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/#/settings");
    await expect(page.getByRole("heading", { level: 1, name: "通用" })).toBeVisible();
    const nav = page.locator(".settings-nav");
    const tabs = page.locator(".settings-tabs");
    await expect(nav).toBeVisible();
    await expect(tabs).toBeHidden();
    await expect(nav.getByRole("link", { name: "通用" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("combobox", { name: "新对话默认内核" })).toHaveValue("tuantuan");

    // 主题分段可直接用键盘切换，修改立即生效。
    const themeGroup = page.getByRole("radiogroup", { name: "主题" });
    const next = theme === "dark" ? "浅色" : "深色";
    await themeGroup.getByRole("radio", { name: next, exact: true }).check();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme === "dark" ? "light" : "dark");
    await themeGroup.getByRole("radio", { name: theme === "dark" ? "深色" : "浅色", exact: true }).check();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.screenshot({ path: resolve(output, `general-1280-${theme}.png`) });

    await nav.getByRole("link", { name: "消息渠道" }).click();
    await expect(page).toHaveURL(/#\/settings\/channels$/);
    await expect(page.getByRole("heading", { level: 1, name: "消息渠道" })).toBeVisible();
    await expect(page.getByRole("button", { name: "连接微信", exact: true })).toBeEnabled();

    for (const width of [768, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/#/settings");
      await expect(page.getByRole("heading", { level: 1, name: "通用" })).toBeVisible();
      await expect(nav).toBeHidden();
      await expect(tabs).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const panel = page.locator(".settings-main");
      // 共享外壳在断点切换时会以动画调整侧栏留白。
      await expect.poll(async () => (await panel.boundingBox())!.x).toBeLessThanOrEqual(24);
      // 内容区必须占满可用宽度，不能落进原本给导航的窄列。
      await expect.poll(async () => (await panel.boundingBox())!.width).toBeGreaterThanOrEqual(width - 64);
      if (width === 390) await page.screenshot({ path: resolve(output, `general-390-${theme}.png`) });
    }

    // 窄屏横向标签：切换分区后当前标签在可见范围内。
    await tabs.getByRole("link", { name: "账号与安全" }).click();
    await expect(page).toHaveURL(/#\/settings\/account$/);
    const current = tabs.getByRole("link", { name: "账号与安全" });
    await expect(current).toHaveAttribute("aria-current", "page");
    await expect(current).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });
}
