import { resolve } from "node:path";
import { expect, test, type Page } from "./test-fixtures";
import { hostedHome, icpNumber, mockHostedSite } from "./hosted-site";

const evidenceDir = resolve(import.meta.dirname, "../../output/playwright/login-orbit");

async function checkLayout(page: Page, width: number) {
  await expect(page.locator(".auth-wordmark img")).toHaveAttribute("src", "/tuantuan-mark.svg");
  const art = page.locator(".auth-artwork");
  const form = page.getByRole("form", { name: "欢迎登录" });
  await expect(art.locator(".tt-robot")).toHaveAttribute("src", /\/assets\/auth-orbit-robot-[\w-]+\.webp/);
  await expect(art.getByRole("button", { name: "和团团打招呼" })).toBeInViewport();
  await expect(form).toBeInViewport();
  const card = (await form.boundingBox())!;
  const artwork = (await art.boundingBox())!;
  if (width > 860) {
    expect(card.x + card.width / 2).toBeGreaterThan(width / 2);
  } else {
    expect(card.y).toBeGreaterThanOrEqual(artwork.y + artwork.height - 4);
    expect(card.x + card.width / 2).toBeCloseTo(width / 2, 0);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

const viewports = [
  { width: 1672, height: 941 }, { width: 1440, height: 900 }, { width: 1024, height: 640 },
  { width: 768, height: 1024 }, { width: 600, height: 700 }, { width: 430, height: 764 },
  { width: 390, height: 844 }, { width: 320, height: 568 },
];

for (const theme of ["light", "dark", "blue"]) {
  for (const size of theme === "blue" ? [viewports[1], viewports[3], viewports[6]] : viewports) {
    test(`${theme} login at ${size.width}×${size.height} keeps sign-in controls and public links reachable`, async ({ page, baseURL }) => {
      await mockHostedSite(page, baseURL);
      await page.addInitScript(value => localStorage.setItem("tuantuan-theme", value), theme);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize(size);
      await page.goto(hostedHome);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await checkLayout(page, size.width);

      const qq = page.getByRole("button", { name: "使用 QQ 登录" });
      await expect(qq).toBeEnabled();
      await expect(qq).toHaveText("QQ 登录");
      const qqBounds = (await qq.boundingBox())!;
      expect(qqBounds.width).toBeGreaterThanOrEqual(44);
      expect(qqBounds.height).toBeGreaterThanOrEqual(44);
      await expect(qq).toBeInViewport({ ratio: 1 });

      const footer = page.getByRole("contentinfo", { name: "网站页脚" });
      const registration = footer.getByRole("link", { name: icpNumber });
      await registration.scrollIntoViewIfNeeded();
      await expect(registration).toBeInViewport();
      const original = size.width === 1672 ? "wide" : size.width === 430 ? "mobile" : undefined;
      if (original) {
        const robot = page.locator(".tt-robot");
        await expect(robot).toHaveJSProperty("naturalWidth", 1124);
        await page.screenshot({ path: resolve(evidenceDir, `${theme}-${original}.png`), animations: "disabled" });
      }
    });
  }
}

test("the mascot reacts to the real form and keeps its focus behavior with reduced motion", async ({ page, baseURL }) => {
  await mockHostedSite(page, baseURL);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(hostedHome);
  const stage = page.locator(".tt-stage");
  await expect(stage.locator(".tt-avatar")).toHaveCSS("animation-name", "none");
  await page.getByRole("combobox", { name: "邮箱" }).focus();
  await expect(stage).toHaveAttribute("data-state", "attentive");
  await page.getByLabel("密码", { exact: true }).focus();
  await expect(stage).toHaveAttribute("data-state", "private");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(stage).toHaveAttribute("data-state", "concerned");
  await expect(page.getByRole("combobox", { name: "邮箱" })).toBeFocused();
  const greet = page.getByRole("button", { name: "和团团打招呼" });
  await greet.focus();
  await greet.press("Enter");
  await expect(stage).toHaveAttribute("data-state", "wink");
  await expect(stage).toHaveAttribute("data-state", "cheerful");
});

test("the login layout switches at 861px and keeps keyboard controls usable", async ({ page, baseURL }) => {
  await mockHostedSite(page, baseURL);
  await page.setViewportSize({ width: 861, height: 900 });
  await page.goto(hostedHome);
  for (const width of [861, 860, 861]) {
    await page.setViewportSize({ width, height: 900 });
    await checkLayout(page, width);
  }

  const password = page.getByLabel("密码", { exact: true });
  await page.getByRole("button", { name: "显示密码" }).click();
  await expect(password).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "隐藏密码" }).click();
  await expect(password).toHaveAttribute("type", "password");
  const email = page.getByRole("combobox", { name: "邮箱" });
  for (const [field, value] of [[email, "preview@example.com"], [password, "sample-password"]] as const) {
    const label = page.locator(`label[for="${await field.getAttribute("id")}"]`);
    await expect(label).toHaveCSS("opacity", "0");
    await field.focus();
    await expect(label).toHaveCSS("opacity", "1");
    await field.fill(value);
    await field.blur();
    await expect(label).toHaveCSS("opacity", "1");
    await field.clear();
    await field.blur();
    await expect(label).toHaveCSS("opacity", "0");
  }

  for (const width of [1672, 375]) {
    await page.setViewportSize({ width, height: 900 });
    const trigger = page.getByRole("button", { name: "交流群" });
    await trigger.click();
    const group = page.getByRole("dialog", { name: "团团交流群" });
    await expect(group).toBeInViewport({ ratio: 1 });
    await expect(group.getByRole("img", { name: "团团交流群 QQ 二维码" })).toBeVisible();
    await expect(group.getByRole("link", { name: "团团交流群" })).toHaveAttribute("href", "https://qm.qq.com/q/s8FpW2CnHa");
    await page.keyboard.press("Escape");
    await expect(group).toBeHidden();
    await expect(trigger).toBeFocused();
  }
});
