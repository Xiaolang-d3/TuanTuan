import { expect, test as base } from "@playwright/test";
import { COOKIE_SESSION_MARKER, SESSION_HEADER } from "../src/api/sessionHeaders";

export { expect };
export type { Page } from "@playwright/test";

export const test = base.extend({
  page: async ({ page, baseURL }, use) => {
    if (baseURL === "http://127.0.0.1:4173" && !process.env.PLAYWRIGHT_EXTERNAL_SERVER) {
      await page.route(`${baseURL}/auth/me`, route =>
        route.request().headers()[SESSION_HEADER.toLowerCase()] === COOKIE_SESSION_MARKER
          ? route.fulfill({ status: 401, json: { detail: "请先登录" } })
          : route.fallback()
      );
    }
    // UI regressions use system fallbacks and must not depend on public font CDNs.
    await page.route(/^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//, route => route.fulfill({
      contentType: "text/css",
      body: ""
    }));
    await use(page);
  }
});

/**
 * Marks the account as having seen the first-run guide.
 * Specs that start on the home dashboard describe returning users, so the
 * one-time guide must not sit on top of the page they are inspecting.
 */
export async function seedFirstRunDone(page: Page, email: string) {
  await page.addInitScript(key => localStorage.setItem(key, "done"), `tuantuan-first-run:${email}`);
}
