import { randomUUID } from "node:crypto";
import { chromium } from "@playwright/test";
import { tokenStorageKey } from "../src/features/auth/session";
import { expect, seedFirstRunDone, test } from "./test-fixtures";

// The real FastAPI e2e server serves this checkout's frontend/dist, not Vite's
// development server. CI must restore the candidate build before starting it.
test.use({ baseURL: "http://127.0.0.1:4184" });

test("core smoke: login artwork loads before authentication", async ({ page }) => {
  const artworkResponse = page.waitForResponse(response =>
    /\/auth-orbit-robot(?:-[\w-]+)?\.webp$/.test(new URL(response.url()).pathname)
  );
  await page.goto("/");
  const response = await artworkResponse;
  expect(response.status()).toBe(200);
  const brand = page.locator(".auth-wordmark img");
  await expect(brand).toHaveAttribute("src", "/tuantuan-mark.svg");
  expect(await brand.evaluate(async image => {
    await (image as HTMLImageElement).decode();
    return (image as HTMLImageElement).naturalWidth;
  })).toBeGreaterThan(0);
  expect(await page.evaluate(async src => {
    const image = new Image();
    image.src = src;
    await image.decode();
    return image.naturalWidth;
  }, response.url())).toBeGreaterThan(300);
});

test("core smoke: email login survives closing Chromium until logout", async ({ request, baseURL }, testInfo) => {
  test.setTimeout(60_000);
  const email = `session-${randomUUID()}@local.test`;
  const password = "local-session-test-passphrase";
  expect((await request.post("/auth/register", { data: { email, password } })).ok()).toBe(true);
  const profile = testInfo.outputPath("browser-profile");
  const options = { baseURL, channel: testInfo.project.use.channel };
  const browser = await chromium.launchPersistentContext(profile, options);
  try {
    await browser.route(/^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//, route => route.fulfill({ body: "" }));
    const [page] = browser.pages();
    await seedFirstRunDone(page, email);
    await page.goto("/");
    await page.getByLabel("邮箱", { exact: true }).fill(email);
    await page.getByLabel("密码", { exact: true }).fill(password);
    const signingIn = page.waitForResponse(response => new URL(response.url()).pathname === "/auth/login");
    await page.getByRole("button", { name: "登录", exact: true }).click();
    const login = await signingIn;
    expect(login.ok()).toBe(true);
    const session = await login.json();
    expect(session).not.toHaveProperty("access_token");
    const cookie = (await browser.cookies()).find(item => item.name === "tuantuan_session");
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax" });
    expect(Math.abs((cookie?.expires ?? 0) - session.expires_at)).toBeLessThan(3);
    expect(await page.evaluate(key => [sessionStorage.getItem(key), localStorage.getItem(key)], tokenStorageKey)).toEqual([null, null]);
    await expect(page.getByRole("button", { name: "账号菜单", exact: true })).toBeVisible();
  } finally {
    await browser.close();
  }

  const reopened = await chromium.launchPersistentContext(profile, options);
  try {
    await reopened.route(/^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//, route => route.fulfill({ body: "" }));
    const [page] = reopened.pages();
    const restoring = page.waitForResponse(response => new URL(response.url()).pathname === "/auth/me");
    await page.goto("/");
    const restored = await restoring;
    expect(restored.ok()).toBe(true);
    expect((await restored.json()).user.email).toBe(email);
    expect(await restored.headerValue("set-cookie")).toBeNull();
    await page.getByRole("button", { name: "账号菜单", exact: true }).click();
    await page.getByRole("menuitem", { name: "退出登录", exact: true }).click();
    await expect(page.getByLabel("密码", { exact: true })).toBeVisible();
    expect((await reopened.cookies()).some(item => item.name === "tuantuan_session")).toBe(false);
    await page.reload();
    await expect(page.getByLabel("密码", { exact: true })).toBeVisible();
  } finally {
    await reopened.close();
  }
});

test("core smoke: account imports a file, chats with it and reloads saved history", async ({ page }) => {
  test.setTimeout(90_000);
  const email = `smoke-${randomUUID()}@local.test`;
  const password = "synthetic-core-smoke-password";
  const fact = "核心冒烟资料：每周整理一次阅读笔记。";
  const question = "根据我的知识库回答：多久整理一次阅读笔记？";

  // Onboarding is unrelated to this deployment check; only its local UI flag is
  // seeded. Registration, file operations and chat all use the actual APIs.
  await seedFirstRunDone(page, email);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /创建本地账户|欢迎登录/ })).toBeVisible();
  if (await page.getByRole("button", { name: "切换到注册", exact: true }).isVisible()) {
    await page.getByRole("button", { name: "切换到注册", exact: true }).click();
  }
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByLabel("确认密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await expect(page.getByRole("button", { name: "账号菜单", exact: true })).toBeVisible();
  await page.goto("/#/library");
  const upload = page.getByLabel("选择上传文件", { exact: true });
  await expect(upload).toBeAttached();

  // A reload must restore this account through the backend, not merely leave a
  // token in browser storage. This also verifies that authenticated UI boots.
  const restoredIdentity = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/auth/me" && response.request().method() === "GET"
  );
  await page.reload();
  const identity = await restoredIdentity;
  expect(identity.ok()).toBe(true);
  expect((await identity.json()).user.email).toBe(email);
  await expect(upload).toBeAttached();

  await upload.setInputFiles({
    name: "core-smoke.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(fact)
  });
  const files = page.getByRole("table", { name: "文件列表", exact: true });
  await expect(files.locator("tbody tr")).toHaveCount(1, { timeout: 20_000 });
  await expect(files).toContainText("core-smoke.md");
  await files.getByRole("button", { name: "预览 core-smoke", exact: true }).click();
  const preview = page.getByRole("complementary", { name: "文件快速预览", exact: true });
  await expect(preview).toBeVisible();
  await preview.getByRole("button", { name: "AI 读取内容", exact: true }).click();
  await expect(preview).toContainText(fact);
  const longTermUse = preview.getByRole("checkbox", { name: "长期使用", exact: true });
  await expect(longTermUse).toBeEnabled({ timeout: 20_000 });
  // The controlled checkbox changes after the API save, not on the click itself.
  await longTermUse.click();
  await expect(longTermUse).toBeChecked();
  await preview.getByRole("button", { name: "关闭快速预览", exact: true }).click();

  await page.goto("/#/chat");
  await page.getByRole("textbox", { name: "输入消息", exact: true }).fill(question);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const log = page.getByRole("log");
  // LocalTestModel emits this prefix only after the real Agent runtime has read
  // library evidence. The unique account has exactly one available source.
  const answer = log.getByRole("region", { name: "输出结果", exact: true });
  await expect(answer).toContainText("已根据资料库完成：", { timeout: 20_000 });
  await expect(answer).toContainText("每周整理一次阅读笔记");
  await expect(log.getByRole("button", { name: "重新生成回答", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/#\/chat\/\d+$/);
  const conversationUrl = page.url();

  await page.reload();
  await expect(page).toHaveURL(conversationUrl);
  await expect(log).toContainText(question);
  await expect(answer).toContainText("已根据资料库完成：");
  await expect(answer).toContainText("每周整理一次阅读笔记");
});
