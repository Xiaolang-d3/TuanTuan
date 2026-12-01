import { expect, test } from "./test-fixtures";

const requestId = "32fe22a6-d99b-4cc0-b8fd-ee16800dece7";
const prompt = "生成一张星空海报";
const createdAt = "2026-11-29T12:00:00Z";
const previewProfileId = "image-profile";
const previewComparisonKey = "p".repeat(64);
const previewResponse = {
  eligible: true,
  selection: { profile_id: previewProfileId, model_name: "sample-image", service_name: "示例图片服务", reason: "默认模型", sizes: ["auto"] },
  comparison_key: previewComparisonKey,
  requires_confirmation: false,
  candidates: [{ profile_id: previewProfileId, model_name: "sample-image", service_name: "示例图片服务", eligible: true }],
};
const submittedBody = { request_id: requestId, profile_id: previewProfileId, size: "auto", comparison_key: previewComparisonKey };
const fixtures: Record<string, unknown> = {
  "/auth/me": { user: { id: 1, email: "release@local.test", display_name: "验收用户", has_avatar: false } },
  "/system/database-status": { status: "ready", schema_version: 46, required_schema_version: 46 },
  "/conversations": [{ id: 9, title: "图片确认验收", status: "active", message_count: 2, task_status: "active", updated_at: createdAt }],
  "/chat/messages": [
    { id: 91, role: "user", content: prompt, created_at: createdAt },
    { id: 92, role: "assistant", content: "图片建议", created_at: createdAt, payload: { image_proposal: { request_id: requestId, prompt } } },
  ],
  "/agent/runs/current": { run: null },
  "/agent/kernels": { default_kernel: "tuantuan", choices: [] },
  "/agent/capabilities": { configured: true, active_model_name: "test", tools: [] },
  "/attachments/config": { storage: "local", vision_enabled: false, checks: [] },
  "/agent/model-selection/preview": previewResponse,
};

test("home sends an image prompt to a fresh chat without a configured text model", async ({ page, context, baseURL }) => {
  const conversation = { id: 9, title: "新对话", status: "active", message_count: 0, task_status: "active", updated_at: createdAt };
  const imageConnection = { id: "sample-images", name: "示例图片服务", model_base_url: "https://images.example.test/v1", model_protocol: "images", api_key_configured: true, enabled: true, revision: 1 };
  const imageProfile = { id: "image-profile", connection_id: imageConnection.id, model_name: "sample-image", enabled: true, revision: 1, output_types: ["image"], supported_purposes: ["image"] };
  const messages = fixtures["/chat/messages"] as Array<object>;
  const chatPrompts: string[] = [];
  const confirmations: unknown[] = [];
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
    if (path === "/agent/model-connections") return route.fulfill({ json: {
      connections: [imageConnection], profiles: [imageProfile], default_profile_id: null,
      purpose_defaults: { chat: null, image: imageProfile.id, vision: null }, purpose_version: 1,
    } });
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
    if (path === "/image-studio/chat-proposals/92/submit") confirmations.push(request.postDataJSON());
    if (path in fixtures) return route.fulfill({ json: fixtures[path] });
    return route.fulfill({ status: 404, json: { detail: "Not found" } });
  });

  await page.goto("/#/home");
  const home = page.getByRole("region", { name: "工作台", exact: true });
  await home.getByRole("textbox", { name: "工作台草稿" }).fill(prompt);
  await home.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page).toHaveURL(/#\/chat\/9$/);
  await expect(page.getByRole("region", { name: "图片生成提案" })).toContainText(prompt);
  await expect(page.getByRole("button", { name: "确认生成图片" })).toBeEnabled();
  expect(chatPrompts).toEqual([prompt]);
  expect(confirmations).toEqual([]);
});

for (const mode of ["lost-response", "generic-rejection", "busy", "model-unconfigured", "credentials-unavailable", "storage-unavailable"] as const) {
  test(`chat image proposal preserves submission state after ${mode}`, async ({ page, context, baseURL }) => {
    const submissions: unknown[] = [];
    const modelRejected = mode === "model-unconfigured" || mode === "credentials-unavailable";
    const rejectionMessage = mode === "busy" ? "当前图片任务已满" : "请检查图片模型设置";
    const retryable = mode === "busy" || modelRejected;
    await context.addInitScript(blockStorage => {
      sessionStorage.setItem("tuantuan-auth-token", "test-only");
      localStorage.setItem("tuantuan-first-run:release@local.test", "done");
      if (blockStorage) Object.defineProperty(window, "indexedDB", { get() { throw new Error("IndexedDB blocked"); } });
    }, mode === "storage-unavailable");
    const origin = new URL(baseURL!).origin;
    await context.route(url => url.origin !== origin, route => route.abort());
    await context.route(`${baseURL}/**`, route => {
      const request = route.request();
      if (!["fetch", "xhr"].includes(request.resourceType())) return route.continue();
      const path = new URL(request.url()).pathname.replace(/^\/api(?=\/)/, "");
      if (path === "/image-studio/chat-proposals/92/submit") {
        submissions.push(request.postDataJSON());
        if (mode === "generic-rejection") return route.fulfill({ status: 400, json: { detail: "Generic error" } });
        if (retryable && submissions.length === 1) {
          const status = mode === "busy" ? 409 : mode === "model-unconfigured" ? 400 : 503;
          const code = mode === "busy" ? "image_studio_busy" : "image_studio_model_unavailable";
          return route.fulfill({ status, json: { detail: { code, message: rejectionMessage } } });
        }
        return route.abort();
      }
      if (path in fixtures) return route.fulfill({ json: fixtures[path] });
      return route.fulfill({ status: 404, json: { detail: "Not found" } });
    });

    await page.goto("/#/chat/9");
    const confirm = page.getByRole("button", { name: "确认生成图片" });
    await expect(page.getByRole("region", { name: "图片生成提案" })).toContainText(prompt);
    if (mode === "storage-unavailable") {
      await expect(page.getByText(/无法访问安全的提交记录/)).toBeVisible();
      await expect(confirm).toHaveCount(0);
      await expect(page.getByRole("button", { name: "查询原任务" })).toBeVisible();
      expect(submissions).toEqual([]);
      return;
    }

    const other = await context.newPage();
    await other.goto("/#/chat/9");
    const otherConfirm = other.getByRole("button", { name: "确认生成图片" });
    await expect(otherConfirm).toBeEnabled();
    await expect(confirm).toBeEnabled();
    if (mode === "lost-response") {
      await Promise.all([confirm.click(), otherConfirm.click()]);
      await expect(other.getByText(/无法确认是否已受理/)).toBeVisible();
    } else {
      await confirm.click();
    }
    await expect.poll(() => submissions.length).toBe(1);
    if (retryable) {
      await expect(page.getByRole("alert").filter({ hasText: rejectionMessage })).toBeVisible();
    }
    await other.reload();

    if (retryable) {
      await expect(otherConfirm).toBeEnabled();
      expect(submissions).toEqual([submittedBody]);
      await otherConfirm.click();
      await expect.poll(() => submissions.length).toBe(2);
      expect(submissions[1]).toEqual(submittedBody);
    }
    await expect(other.getByText(/无法确认是否已受理/)).toBeVisible();
    await expect(otherConfirm).toHaveCount(0);
    await other.getByRole("button", { name: "查询原任务" }).click();
    await expect(other.getByText(/无法确认是否已受理/)).toBeVisible();
    expect(submissions).toEqual(Array.from({ length: retryable ? 2 : 1 }, () => submittedBody));
  });
}
