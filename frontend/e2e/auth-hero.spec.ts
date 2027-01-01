import { resolve } from "node:path";
import { expect, test, type Page } from "./test-fixtures";
import { hostedHome, icpNumber, mockHostedSite } from "./hosted-site";

const evidenceDir = resolve(import.meta.dirname, "../../output/playwright/auralis-login");

test.use({ deviceScaleFactor: 2 });

async function checkLayout(page: Page, width: number) {
  const brand = page.getByRole("heading", { name: "TuanTuan", exact: true });
  const logo = brand.locator("svg.final-brand-icon");
  await expect(logo).toBeVisible();
  await expect(logo.locator(".auth-brand-gradient-end")).toHaveCSS("stop-color", (await page.locator("html").getAttribute("data-theme")) === "dark" ? "rgb(109, 166, 244)" : "rgb(78, 125, 224)");
  if (width >= 768 || page.viewportSize()!.height >= 640) await expect(page.getByText("从对话开始，让工作更简单", { exact: true })).toBeVisible();
  const art = page.locator(".auth-artwork");
  const form = page.getByRole("form", { name: "欢迎登录" });
  await expect(form).toBeInViewport();
  const card = (await form.boundingBox())!;
  await expect(art).toBeVisible();
  await expect(art).toHaveAttribute("viewBox", "0 0 1920 1080");
  await expect(art.locator(".auth-wave")).toHaveCount(3);
  await expect(art).toHaveCSS("pointer-events", "none");
  await expect(art).toHaveAttribute("preserveAspectRatio", "xMidYMid slice");
  await expect(form).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const artwork = (await art.boundingBox())!;
  expect(artwork.x).toBe(0);
  expect(artwork.y).toBe(0);
  expect(artwork.width).toBe(width);
  expect(artwork.height).toBe(page.viewportSize()!.height);
  expect(card.x + card.width / 2).toBeCloseTo(width / 2, 0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

const viewports = [
  { width: 1920, height: 1080 }, { width: 1366, height: 768 }, { width: 1024, height: 640 },
  { width: 768, height: 1024 }, { width: 600, height: 700 }, { width: 430, height: 764 },
  { width: 390, height: 844 }, { width: 320, height: 568 },
];

for (const theme of ["light", "dark"]) {
  for (const size of viewports) {
    test(`${theme} login at ${size.width}×${size.height} keeps sign-in controls and public links reachable`, async ({ page, baseURL }) => {
      await mockHostedSite(page, baseURL);
      await page.route("**/auth/config", route => route.fulfill({
        json: { enabled: true, setup_required: false, registration_open: true, qq_enabled: true, email_otp_available: true }
      }));
      await page.addInitScript(value => localStorage.setItem("tuantuan-theme", value), theme);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize(size);
      await page.goto(hostedHome);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await checkLayout(page, size.width);

      if (size.width < 768) {
        for (const name of ["切换到注册", "显示密码"]) {
          const bounds = (await page.getByRole("button", { name }).boundingBox())!;
          expect(bounds.width).toBeGreaterThanOrEqual(44);
          expect(bounds.height).toBeGreaterThanOrEqual(44);
        }
      }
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
      const capture = size.width === 1920 ? "desktop" : size.width === 430 ? "mobile" : undefined;
      if (capture) {
        await page.screenshot({ path: resolve(evidenceDir, `${theme}-${capture}.png`), animations: "disabled" });
      }
    });
  }
}

test("the hero stays decorative and keyboard validation returns focus to the form", async ({ page, baseURL }) => {
  await mockHostedSite(page, baseURL);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(hostedHome);
  const art = page.locator(".auth-artwork");
  await expect(art).toHaveAttribute("aria-hidden", "true");
  const wave = art.locator(".auth-wave path").first();
  const initial = await wave.getAttribute("d");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(wave).not.toHaveAttribute("d", initial!);
  await expect(art).toHaveCSS("animation-name", "none");
  const login = page.getByRole("button", { name: "切换到登录" });
  const register = page.getByRole("button", { name: "切换到注册" });
  const email = page.getByRole("combobox", { name: "邮箱" });
  const title = page.getByText("从对话开始，让工作更简单", { exact: true });
  // 关闭入场动画后再量位置。
  await page.emulateMedia({ reducedMotion: "reduce" });
  const titleTop = (await title.boundingBox())!.y;
  await login.press("ArrowRight");
  await expect(register).toBeFocused();
  await expect(register).toHaveAttribute("aria-pressed", "true");
  expect((await title.boundingBox())!.y).toBeCloseTo(titleTop, 0);
  await register.press("ArrowLeft");
  await expect(login).toHaveAttribute("aria-pressed", "true");
  await register.focus();
  await page.keyboard.press("Tab");
  await expect(email).toBeFocused();
  const submit = page.getByRole("button", { name: "登录", exact: true });
  const initialTop = (await submit.boundingBox())!.y;
  await submit.press("Enter");
  await expect(email).toBeFocused();
  await expect(page.getByText("请输入邮箱", { exact: true })).toBeVisible();
  expect((await submit.boundingBox())!.y).toBeCloseTo(initialTop, 0);
});

test("the login form stays centered across 1024px and keeps keyboard controls usable", async ({ page, baseURL }) => {
  await mockHostedSite(page, baseURL);
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto(hostedHome);
  for (const width of [1024, 1023, 1024]) {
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

  for (const [label, theme] of [["深色", "dark"], ["浅色", "light"]]) {
    await page.getByRole("button", { name: new RegExp(`切换到${label}$`) }).press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  }
});

test("the code-sent message stays below the verification code input", async ({ page, baseURL }) => {
  await mockHostedSite(page, baseURL);
  await page.route("**/auth/config", route => route.fulfill({
    json: { enabled: true, setup_required: false, registration_open: true, email_otp_available: true }
  }));
  await page.route("**/auth/email-otp/login/request", route => route.fulfill({ json: { ok: true } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(hostedHome);
  await page.getByRole("button", { name: "使用邮箱验证码登录" }).click();
  await page.getByRole("combobox", { name: "邮箱" }).fill("preview@example.com");
  await page.getByRole("button", { name: "获取验证码" }).click();
  const message = (await page.getByText("验证码发送成功").boundingBox())!;
  const input = (await page.getByRole("dialog").getByRole("textbox", { name: "邮箱验证码" }).boundingBox())!;
  expect(message.y).toBeGreaterThanOrEqual(input.y + input.height);
});
