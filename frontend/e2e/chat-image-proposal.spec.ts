import { expect, test } from "./test-fixtures";

const requestId = "32fe22a6-d99b-4cc0-b8fd-ee16800dece7";
const prompt = "生成一张星空海报";
const createdAt = "2026-11-29T12:00:00Z";
const taskPath = `/image-studio/tasks/${requestId}`;
const asset = { id: "generated", origin: "generated", kind: "image", original_filename: "生成图片.png", parse_status: "parsed", width: 400, height: 320 };
const baseTask = {
  id: requestId,
  prompt,
  size: "auto",
  profile_id: null,
  model_name: "sample-image",
  status: "running",
  created_at: createdAt,
  conversation_id: 9,
  assets: [],
};
const doneTask = { ...baseTask, status: "done", assets: [asset], duration_ms: 8250 };
const acceptedRun = { provider: "local", platform: "local", rounds: 0, status: "done", duration_ms: 100, events: [] };
const fixtures: Record<string, unknown> = {
  "/auth/me": { user: { id: 1, email: "release@local.test", display_name: "验收用户", has_avatar: false } },
  "/system/database-status": { status: "ready", schema_version: 46, required_schema_version: 46 },
  "/conversations": [{ id: 9, title: "图片直接生成验收", status: "active", message_count: 2, task_status: "active", updated_at: createdAt }],
  "/chat/messages": [
    { id: 91, role: "user", content: prompt, created_at: createdAt },
    { id: 92, role: "assistant", content: "", created_at: createdAt, payload: { image_proposal: { request_id: requestId, prompt }, agent: acceptedRun } },
  ],
  "/agent/runs/current": { run: null },
  "/presentations": { jobs: [], next_cursor: null },
  "/document-reviews": { jobs: [] },
  "/agent/kernels": { default_kernel: "tuantuan", choices: [] },
  "/agent/capabilities": { configured: true, active_model_name: "test", tools: [] },
  "/attachments/config": { storage: "local", vision_enabled: false, checks: [] },
};

const thumbnail = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="320" viewBox="0 0 96 72"><rect width="96" height="72" fill="#20304a"/><circle cx="48" cy="36" r="18" fill="#eac77a"/></svg>';

test("chat image request generates directly without a confirmation card", async ({ page, context, baseURL }, testInfo) => {
  await context.addInitScript(() => {
    sessionStorage.setItem("tuantuan-auth-token", "test-only");
    localStorage.setItem("tuantuan-first-run:release@local.test", "done");
  });
  const origin = new URL(baseURL!).origin;
  await context.route(url => url.origin !== origin, route => route.abort());
  let reads = 0;
  const firstRead = Promise.withResolvers<void>();
  const waitingForCompletion = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const thumbnailRequested = Promise.withResolvers<void>();
  const thumbnailReady = Promise.withResolvers<void>();
  await page.addInitScript(() => {
    const decode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = async function () {
      await decode.call(this);
      if (!this.src.startsWith("blob:")) return;
      await new Promise<void>(resolve => {
        window.addEventListener("test:preview-decoded", () => resolve(), { once: true });
        document.documentElement.dataset.testPreviewDecoding = "true";
      });
    };
  });
  await context.route(`${baseURL}/**`, async route => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) return route.continue();
    const path = new URL(request.url()).pathname.replace(/^\/api(?=\/)/, "");
    if (path === taskPath) {
      reads += 1;
      if (reads > 2) return route.fulfill({ json: { ...doneTask, duration_ms: undefined } });
      if (reads === 2) return route.fulfill({ json: doneTask });
      await firstRead.promise;
      return route.fulfill({ json: baseTask });
    }
    if (path === `${taskPath}/completion`) {
      waitingForCompletion.resolve();
      await complete.promise;
      return route.fulfill({ json: doneTask });
    }
    if (path === "/chat-assets/generated/thumbnail") {
      thumbnailRequested.resolve();
      await thumbnailReady.promise;
      return route.fulfill({ contentType: "image/svg+xml", body: thumbnail });
    }
    if (path in fixtures) return route.fulfill({ json: fixtures[path] });
    return route.fulfill({ status: 404, json: { detail: "Not found" } });
  });

  await page.goto("/#/chat/9");
  const reply = page.locator(".message.assistant");
  const completion = reply.getByText("已完成", { exact: true });
  const checking = page.getByRole("status", { name: "正在查询图片任务" });
  await expect(checking.locator(".image-generation-waterfall")).toBeVisible();
  await expect(completion).toHaveCount(0);
  await expect(page.getByText("正在查询图片任务…")).toHaveCount(0);
  const initialCard = await checking.elementHandle();
  firstRead.resolve();
  const progress = page.getByRole("status", { name: "正在生成图片" });
  await expect(progress).toBeVisible();
  await expect(completion).toHaveCount(0);
  await expect(reply.getByText(/用时/)).toHaveCount(0);
  expect(await progress.evaluate((card, initial) => card === initial, initialCard)).toBe(true);
  const logo = page.locator(".brand-mark");
  await expect(logo.locator("img")).toBeVisible();
  await expect(logo).toHaveCSS("border-top-width", "0px");
  await expect(logo).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const waterfall = progress.locator(".image-generation-waterfall");
  await expect(waterfall).toBeVisible();
  expect(await waterfall.evaluate(node => {
    const animation = getComputedStyle(node, "::after");
    return { name: animation.animationName, duration: animation.animationDuration };
  })).toEqual({ name: "image-generation-waterfall-scan", duration: "3.4s" });
  const composer = page.locator(".chat-composer .creation-entry-form");
  const composerAnimation = await composer.evaluate(node => getComputedStyle(node, "::before").animation);
  expect(composerAnimation).toContain("creation-border-glow");
  expect(await progress.evaluate(node => getComputedStyle(node, "::after").animation)).toBe(composerAnimation);
  const composerMask = await composer.evaluate(node => getComputedStyle(node, "::before").maskComposite);
  expect(composerMask).toContain("exclude");
  for (const [width, maxCardWidth] of [[320, 240], [375, 240], [768, 320], [1280, 320]]) {
    await page.setViewportSize({ width, height: 844 });
    const { width: cardWidth, height: cardHeight, x } = (await progress.boundingBox())!;
    expect(cardWidth).toBe(maxCardWidth);
    expect(cardHeight).toBe(maxCardWidth * 4 / 5);
    expect(x + cardWidth).toBeLessThanOrEqual(width);
    if (width === 375 || width === 1280) {
      await page.locator(".chat-thread").evaluate(node => node.scrollTo({ top: 0, behavior: "instant" }));
      await page.screenshot({ path: testInfo.outputPath(`image-progress-${width}.png`), animations: "disabled" });
    }
    const edge = await progress.evaluate(node => {
      const style = getComputedStyle(node, "::after");
      return { inset: style.inset, radius: style.borderRadius, mask: style.maskComposite, pointerEvents: style.pointerEvents };
    });
    expect(edge).toEqual({ inset: "-1px", radius: "16px", mask: composerMask, pointerEvents: "none" });
  }
  const messageContent = reply.locator(".message-content");
  await messageContent.evaluate(node => { node.style.maxWidth = "180px"; });
  await expect(progress).toHaveCSS("width", "180px");
  await expect(progress).toHaveCSS("height", "144px");
  await messageContent.evaluate(node => { node.style.removeProperty("max-width"); });
  for (const [theme, accent] of [["light", "rgb(38, 38, 38)"], ["dark", "rgb(237, 237, 237)"]]) {
    await page.locator("html").evaluate((root, value) => { root.dataset.theme = value; }, theme);
    await expect(progress).toHaveCSS("color", accent);
    const dots = await waterfall.evaluate(node => getComputedStyle(node, "::after").backgroundImage);
    expect(dots).toContain(accent);
    const gradient = await progress.evaluate(node => getComputedStyle(node, "::after").backgroundImage.replace(/from [^,]+,/, ""));
    const composerGradient = await composer.evaluate(node => getComputedStyle(node, "::before").backgroundImage.replace(/from [^,]+,/, ""));
    expect(gradient).toMatch(/^conic-gradient\(/);
    expect(gradient).toBe(composerGradient);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await waterfall.evaluate(node => getComputedStyle(node, "::after").display)).toBe("none");
  expect(await progress.evaluate(node => getComputedStyle(node, "::after").animationName)).toBe("none");
  await page.emulateMedia({ forcedColors: "active" });
  expect(await progress.evaluate(node => getComputedStyle(node, "::after").display)).toBe("none");
  await page.emulateMedia({ forcedColors: "none" });
  await expect(page.getByRole("button", { name: "确认生成图片" })).toHaveCount(0);
  await expect(page.getByText("图片模型")).toHaveCount(0);
  await expect(page.getByLabel("生成画幅")).toHaveCount(0);
  await waitingForCompletion.promise;
  complete.resolve();
  await thumbnailRequested.promise;
  const preparing = page.getByRole("status", { name: "正在准备图片预览" });
  await expect(preparing.locator(".image-generation-waterfall")).toBeVisible();
  const preparedFrame = await preparing.boundingBox();
  expect(preparedFrame).not.toBeNull();
  await expect(page.getByRole("button", { name: "预览 生成图片.png" })).toBeDisabled();
  thumbnailReady.resolve();
  await expect(page.locator("html")).toHaveAttribute("data-test-preview-decoding", "true");
  await expect(preparing).toBeVisible();
  await expect(completion).toHaveCount(0);
  await expect(reply.getByText(/用时/)).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("test:preview-decoded")));
  await expect(page.getByRole("figure", { name: "模型生成图片" }).locator("img")).toBeVisible();
  await expect(preparing).toHaveCount(0);
  await expect(page.getByRole("region", { name: "图片生成提案" })).toContainText(prompt);
  const preview = page.getByRole("button", { name: "预览 生成图片.png" });
  expect(await preview.boundingBox()).toEqual(preparedFrame);
  const { width: previewWidth, height: previewHeight } = (await preview.boundingBox())!;
  expect({ width: previewWidth, height: previewHeight }).toEqual({ width: 400, height: 320 });
  await expect(preview.locator("img")).toHaveCSS("object-fit", "contain");
  await expect(preview.locator("img")).toHaveCSS("animation-name", "none");
  await expect(reply.getByRole("button", { name: "复制图片", exact: true })).toHaveCount(1);
  await expect(reply.getByRole("button", { name: /复制回答|复制文字/ })).toHaveCount(0);
  await expect(completion).toBeVisible();
  await expect(reply.getByText("· 用时 8.3 秒", { exact: true })).toBeVisible();
  expect(reads).toBe(1);
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.testPreviewDecoding === "true");
  await expect(completion).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("test:preview-decoded")));
  await expect(preview.locator("img")).toBeVisible();
  await expect(reply.getByText("· 用时 8.3 秒", { exact: true })).toBeVisible();
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.testPreviewDecoding === "true");
  await page.evaluate(() => window.dispatchEvent(new Event("test:preview-decoded")));
  await expect(preview.locator("img")).toBeVisible();
  await expect(completion).toBeVisible();
  await expect(reply.getByText(/用时/)).toHaveCount(0);
});

test("上传单图编辑后刷新只查询原任务", async ({ page, context, baseURL }) => {
  const instruction = "把背景换成星空，保留前景人物";
  const upload = { id: "source-upload", kind: "image", original_filename: "source.png", parse_status: "parsed", conversation_id: 9 };
  const userMessage = { id: 93, role: "user", content: instruction, created_at: createdAt, payload: { attachments: [upload] } };
  const assistantMessage = { id: 94, role: "assistant", content: "", created_at: createdAt, payload: { image_proposal: { request_id: requestId, prompt: instruction }, agent: acceptedRun } };
  let submissions = 0;
  let complete = false;
  await context.addInitScript(() => {
    sessionStorage.setItem("tuantuan-auth-token", "test-only");
    localStorage.setItem("tuantuan-first-run:release@local.test", "done");
  });
  const origin = new URL(baseURL!).origin;
  await context.route(url => url.origin !== origin, route => route.abort());
  await context.route(`${baseURL}/**`, route => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) return route.continue();
    const path = new URL(request.url()).pathname.replace(/^\/api(?=\/)/, "");
    if (path === "/attachments" || path === `/attachments/${upload.id}/parse`) return route.fulfill({ json: upload });
    if (path === "/attachments/config") return route.fulfill({ json: { storage: "local", vision_enabled: true, checks: [] } });
    if (path === "/chat/messages") return route.fulfill({ json: submissions ? [userMessage, assistantMessage] : [] });
    if (path === "/ag-ui") {
      submissions++;
      const body = request.postDataJSON();
      expect(body.forwardedProps).toMatchObject({ attachmentIds: [upload.id], visionAttachmentIds: [upload.id] });
      expect(body.messages.at(-1).content).toBe(instruction);
      const events = [
        { type: "RUN_STARTED", threadId: body.threadId, runId: body.runId },
        { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } },
        { type: "RUN_FINISHED", threadId: body.threadId, runId: body.runId },
      ];
      return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
    }
    if (path === taskPath) return route.fulfill({ json: { ...(complete ? doneTask : baseTask), prompt: instruction, source_attachment_id: upload.id } });
    if (path.endsWith("/thumbnail")) return route.fulfill({ contentType: "image/svg+xml", body: thumbnail });
    if (path in fixtures) return route.fulfill({ json: fixtures[path] });
    return route.fulfill({ status: 404, json: { detail: "Not found" } });
  });
  await page.goto("/#/chat/9");
  await page.locator(".composer-file-input").setInputFiles({ name: "source.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=", "base64") });
  await expect(page.getByRole("group", { name: "待发送图片" })).toBeVisible();
  await page.getByRole("textbox", { name: "输入消息" }).fill(instruction);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("status", { name: "正在生成图片" })).toBeVisible();
  await expect(page.getByText("已完成", { exact: true })).toHaveCount(0);
  await expect(page.getByText("· 用时 0.1 秒", { exact: true })).toHaveCount(0);
  complete = true;
  await page.reload();
  await expect(page.getByRole("figure", { name: "模型生成图片" })).toBeVisible();
  expect(submissions).toBe(1);
});

test("home sends an image prompt to a fresh chat and shows the generated image", async ({ page, context, baseURL }) => {
  const conversation = { id: 9, title: "新对话", status: "active", message_count: 0, task_status: "active", updated_at: createdAt };
  const messages = fixtures["/chat/messages"] as Array<object>;
  const chatPrompts: string[] = [];
  let opened = false;
  await context.addInitScript(() => {
    sessionStorage.setItem("tuantuan-auth-token", "test-only");
    localStorage.setItem("tuantuan-first-run:release@local.test", "done");
  });
  const origin = new URL(baseURL!).origin;
  await context.route(url => url.origin !== origin, route => route.abort());
  await context.route(`${baseURL}/**`, route => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) return route.continue();
    const path = new URL(request.url()).pathname.replace(/^\/api(?=\/)/, "");
    if (path === "/conversations") {
      if (request.method() !== "POST") return route.fulfill({ json: opened ? [conversation] : [] });
      opened = true;
      return route.fulfill({ json: conversation });
    }
    if (path === "/agent/capabilities") return route.fulfill({ json: { configured: false, active_model_name: "", tools: [] } });
    if (path === "/chat/messages") return route.fulfill({ json: chatPrompts.length ? messages : [] });
    if (path === "/ag-ui") {
      const { threadId, runId, messages: postedMessages } = request.postDataJSON();
      chatPrompts.push(postedMessages.at(-1).content);
      const [userMessage, assistantMessage] = messages;
      const events = [
        { type: "RUN_STARTED", threadId, runId },
        { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } },
        { type: "RUN_FINISHED", threadId, runId },
      ];
      return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
    }
    if (path === taskPath) return route.fulfill({ json: doneTask });
    if (path === "/chat-assets/generated/thumbnail") return route.fulfill({ contentType: "image/svg+xml", body: thumbnail });
    if (path in fixtures) return route.fulfill({ json: fixtures[path] });
    return route.fulfill({ status: 404, json: { detail: "Not found" } });
  });

  await page.goto("/#/home");
  const home = page.getByRole("region", { name: "工作台", exact: true });
  await home.getByRole("textbox", { name: "工作台草稿" }).fill(prompt);
  await home.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page).toHaveURL(/#\/chat\/9$/);
  await expect(page.getByRole("figure", { name: "模型生成图片" })).toBeVisible();
  await expect(page.getByRole("button", { name: "确认生成图片" })).toHaveCount(0);
  expect(chatPrompts).toEqual([prompt]);
});
