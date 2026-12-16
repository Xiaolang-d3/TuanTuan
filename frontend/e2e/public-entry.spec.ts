import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "./test-fixtures";
import { icpNumber, icpUrl, mockHostedSite } from "./hosted-site";
import { tokenStorageKey } from "../src/features/auth/session";
const fallbackIcpLink = `body > a[href="${icpUrl}"]`;

test("the sign-in page adapts to desktop and mobile and the product page opens directly", async ({ page }) => {
  await page.route("**/auth/config", (route) => route.fulfill({ json: { enabled: true, setup_required: false, registration_open: true } }));
  const evidenceDir = resolve(import.meta.dirname, "../../output/playwright");
  await mkdir(evidenceDir, { recursive: true });
  await page.goto("/");

  const favicon = page.locator('link[rel="icon"]');
  await expect(favicon).toHaveAttribute("href", "/tuantuan-mark.svg");
  const mark = await page.request.get("/tuantuan-mark.svg");
  expect(mark.ok()).toBe(true);
  const markSource = await mark.text();
  const loginMark = page.locator(".auth-wordmark .final-brand-icon path");
  await expect(loginMark).toBeVisible();
  expect(markSource).toContain(`d="${await loginMark.getAttribute("d")}"`);

  for (const viewport of [{ width: 1280, height: 900 }, { width: 768, height: 900 }, { width: 375, height: 812 }]) {
    await page.setViewportSize(viewport);
    const signIn = page.getByRole("form", { name: "欢迎登录" });
    await expect(signIn).toBeInViewport({ ratio: 1 });
    const brand = page.getByRole("heading", { name: "TuanTuan", exact: true });
    await expect(brand).toBeVisible();
    await expect(brand.locator(".final-brand-icon")).toBeVisible();
    await expect(page.getByRole("heading", { name: /理解你的想法/ })).toHaveCount(0);
    const card = (await signIn.boundingBox())!;
    const art = page.locator(".auth-artwork");
    await expect(art).toBeVisible();
    if (viewport.width >= 1024) {
      expect(card.x + card.width / 2).toBeGreaterThan(viewport.width * 0.7);
      expect(card.x + card.width).toBeLessThan(viewport.width);
    } else {
      expect(card.x + card.width / 2).toBeCloseTo(viewport.width / 2, 0);
    }
    await page.screenshot({ path: resolve(evidenceDir, `login-only-${viewport.width}.png`), animations: "disabled" });
    await expect(page.getByRole("link", { name: "关于 团团" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "交流群" })).toBeVisible();
    await page.goto("/#/about");
    await expect(page).toHaveURL(/#\/about$/);
    await expect(page.getByRole("heading", { name: /理解你的想法/ })).toBeVisible();
    const productLogo = page.locator(".product-intro-brand img");
    await expect(productLogo).toHaveAttribute("src", "/tuantuan-mark.svg");
    await expect.poll(() => productLogo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await expect(page.getByLabel("邮箱", { exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    expect(await page.locator(".product-intro-page").evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    await page.screenshot({ path: resolve(evidenceDir, `product-intro-${viewport.width}.png`), animations: "disabled" });
    await page.goBack();
    await expect(signIn).toBeVisible();
    await expect(page).toHaveTitle("TuanTuan");
  }

  await page.route(/\/auth\/(?:config|login|register|me|logout)(?:[/?]|$)/, (route) => route.abort());
  await page.goto("/#/about");
  await page.reload();
  await expect(page.getByRole("heading", { name: /理解你的想法/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "返回登录" })).toBeVisible();
});

test("the public site shows one centered and usable ICP link on each public page", async ({ page, baseURL }) => {
  await mockHostedSite(page, baseURL);
  const footer = page.getByRole("contentinfo", { name: "网站页脚" });
  async function checkRegistration(viewportWidth: number) {
    const link = footer.getByRole("link", { name: icpNumber });
    await expect(link).toHaveAttribute("href", icpUrl);
    await expect(page.getByRole("link", { name: icpNumber, exact: true })).toHaveCount(1);
    await expect(page.locator(fallbackIcpLink)).toBeHidden();
    await link.scrollIntoViewIfNeeded();
    await expect(link).toBeInViewport();
    const bounds = (await link.boundingBox())!;
    expect(bounds.x + bounds.width / 2).toBeCloseTo(viewportWidth / 2, 0);
    return bounds;
  }

  for (const viewport of [{ width: 1280, height: 900 }, { width: 375, height: 667 }]) {
    await page.setViewportSize(viewport);
    await page.goto("https://xiaocheng.online/");
    const loginHeading = page.getByRole("heading", { name: "欢迎登录" });
    await expect(loginHeading).toBeVisible();

    const registration = await checkRegistration(viewport.width);
    const signIn = page.getByRole("form", { name: "欢迎登录" });
    const privacy = signIn.getByRole("link", { name: "隐私政策" });
    const feedback = signIn.getByRole("link", { name: "帮助与反馈" });
    await expect(privacy).toBeInViewport();
    await expect(feedback).toBeInViewport();
    await expect(feedback).toHaveAttribute("target", "_blank");
    await expect(footer.getByRole("link")).toHaveCount(1);
    const privacyBounds = (await privacy.boundingBox())!;
    const feedbackBounds = (await feedback.boundingBox())!;
    expect(privacyBounds.y).toBeCloseTo(feedbackBounds.y, 0);
    expect(registration.y).toBeGreaterThanOrEqual(privacyBounds.y + privacyBounds.height);

    await privacy.click();
    await expect(page).toHaveURL(/#\/privacy$/);
    const privacyHeading = page.getByRole("heading", { name: "隐私政策", level: 1 });
    await expect(privacyHeading).toBeFocused();
    await expect(privacyHeading).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("heading", { name: "第三方服务" })).toBeVisible();
    await checkRegistration(viewport.width);
    await footer.getByRole("link", { name: "返回登录" }).click();
    await expect(loginHeading).toBeVisible();

    await page.goto("https://xiaocheng.online/#/about");
    const introHeading = page.getByRole("heading", { name: /理解你的想法/ });
    await expect(introHeading).toBeFocused();
    await expect(introHeading).toBeInViewport({ ratio: 1 });
    await footer.getByRole("link", { name: "返回登录" }).click();
    await expect(loginHeading).toBeVisible();
  }
});

test("the injected ICP link is hidden in the signed-in workspace", async ({ page, baseURL }) => {
  await page.addInitScript(key => sessionStorage.setItem(key, "icp-e2e-token"), tokenStorageKey);
  await mockHostedSite(page, baseURL, {
    "/auth/me": { user: { id: 1, email: "workspace@example.test", display_name: "测试用户", has_avatar: false } },
    "/system/database-status": { status: "ready", schema_version: 44, required_schema_version: 44 },
    "/conversations": [{ id: 5, title: "备案回归测试", updated_at: "2026-11-21T00:00:00Z" }],
    "/chat/messages": [],
    "/agent/runs/current": { run: null },
  });

  await page.goto("https://xiaocheng.online/#/chat/5");
  await expect(page.locator(".app-shell.chat-focused")).toBeVisible();
  await expect(page.locator(fallbackIcpLink)).toHaveCount(1);
  await expect(page.locator(fallbackIcpLink)).toBeHidden();
  await expect(page.getByRole("link", { name: icpNumber, exact: true })).toHaveCount(0);
});
