import { expect, test } from "./test-fixtures";

const requestId = "32fe22a6-d99b-4cc0-b8fd-ee16800dece7";
const prompt = "生成一张星空海报";
const createdAt = "2026-11-29T12:00:00Z";
const taskPath = `/image-studio/tasks/${requestId}`;
const asset = { id: "generated", origin: "generated", kind: "image", original_filename: "生成图片.png", parse_status: "parsed" };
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
const doneTask = { ...baseTask, status: "done", assets: [asset] };
const fixtures: Record<string, unknown> = {
  "/auth/me": { user: { id: 1, email: "release@local.test", display_name: "验收用户", has_avatar: false } },
  "/system/database-status": { status: "ready", schema_version: 46, required_schema_version: 46 },
  "/conversations": [{ id: 9, title: "图片直接生成验收", status: "active", message_count: 2, task_status: "active", updated_at: createdAt }],
  "/chat/messages": [
    { id: 91, role: "user", content: prompt, created_at: createdAt },
    { id: 92, role: "assistant", content: "", created_at: createdAt, payload: { image_proposal: { request_id: requestId, prompt } } },
  ],
  "/agent/runs/current": { run: null },
  "/agent/kernels": { default_kernel: "tuantuan", choices: [] },
  "/agent/capabilities": { configured: true, active_model_name: "test", tools: [] },
  "/attachments/config": { storage: "local", vision_enabled: false, checks: [] },
};

const thumbnail = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="72" viewBox="0 0 96 72"><rect width="96" height="72" fill="#20304a"/><circle cx="48" cy="36" r="18" fill="#eac77a"/></svg>';

test("chat image request generates directly without a confirmation card", async ({ page, context, baseURL }) => {
  await context.addInitScript(() => {
    sessionStorage.setItem("tuantuan-auth-token", "test-only");
    localStorage.setItem("tuantuan-first-run:release@local.test", "done");
  });
  const origin = new URL(baseURL!).origin;
  await context.route(url => url.origin !== origin, route => route.abort());
  let reads = 0;
  await context.route(`${baseURL}/**`, route => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) return route.continue();
    const path = new URL(request.url()).pathname.replace(/^\/api(?=\/)/, "");
    if (path === taskPath) {
      reads += 1;
      return route.fulfill({ json: reads === 1 ? baseTask : doneTask });
    }
    if (path === "/chat-assets/generated/thumbnail") return route.fulfill({ contentType: "image/svg+xml", body: thumbnail });
    if (path in fixtures) return route.fulfill({ json: fixtures[path] });
    return route.fulfill({ status: 404, json: { detail: "Not found" } });
  });

  await page.goto("/#/chat/9");
  await expect(page.getByRole("status", { name: "正在生成图片" })).toBeVisible();
  await expect(page.getByRole("region", { name: "图片生成提案" })).toContainText(prompt);
  await expect(page.getByRole("button", { name: "确认生成图片" })).toHaveCount(0);
  await expect(page.getByText("图片模型")).toHaveCount(0);
  await expect(page.getByLabel("生成画幅")).toHaveCount(0);
  await expect(page.getByRole("figure", { name: "模型生成图片" })).toBeVisible();
  expect(reads).toBeGreaterThan(1);
});

test("上传单图编辑后刷新只查询原任务", async ({ page, context, baseURL }) => {
  const instruction = "把背景换成星空，保留前景人物";
  const upload = { id: "source-upload", kind: "image", original_filename: "source.png", parse_status: "parsed", conversation_id: 9 };
  const userMessage = { id: 93, role: "user", content: instruction, created_at: createdAt, payload: { attachments: [upload] } };
  const assistantMessage = { id: 94, role: "assistant", content: "", created_at: createdAt, payload: { image_proposal: { request_id: requestId, prompt: instruction } } };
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
  await expect(page.getByLabel("待发送附件")).toBeVisible();
  await page.getByRole("textbox", { name: "输入消息" }).fill(instruction);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("status", { name: "正在生成图片" })).toBeVisible();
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
