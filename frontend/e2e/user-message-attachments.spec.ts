import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "./test-fixtures";

for (const [theme, hasTouch] of [["light", false], ["dark", false], ["light", true]] as const) test.describe(`${theme} / ${hasTouch ? "touch" : "mouse"}`, () => {
  test.use({ hasTouch });

  test("user message actions stay aligned and reachable", async ({ page, baseURL }) => {
    // Synthetic thumbnail and mocked APIs keep this regression independent of private files and models.
    const image = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 720; canvas.height = 480;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#e6edf7"; context.fillRect(0, 0, 720, 480);
      context.fillStyle = "#637fa7"; context.fillRect(180, 80, 360, 320);
      context.fillStyle = "#f6f8fc"; context.fillRect(220, 120, 280, 240);
      return canvas.toDataURL("image/png").split(",")[1];
    });
    const bytes = Buffer.from(image, "base64");
    const attachment = { id: "a".repeat(32), kind: "image", original_filename: "用于检查图片消息排版和长文件名显示的示意图.png", parse_status: "parsed", content_type: "image/png", vision_status: "consented" };
    const documentAttachment = { id: "c".repeat(32), kind: "document", original_filename: "产品需求说明与验收范围的长文件名测试.txt", parse_status: "parsed", content_type: "text/plain" };
    const pdfAttachment = { id: "d".repeat(32), kind: "document", original_filename: "项目调研报告与需求说明.pdf", parse_status: "parsed", content_type: "application/pdf" };
    const responses: Record<string, unknown> = {
      "/chat/messages/1/artifacts": {
        message_id: 1, snapshot: "a".repeat(64), incomplete: false,
        artifacts: [attachment, pdfAttachment, documentAttachment].map(file => ({ selector: `attachment:${file.id}`, kind: "attachment", filename: file.original_filename, mime_type: file.content_type, attachment_id: file.id, can_index: false }))
      },
      "/auth/me": { user: { id: 1, email: "reader@local.test", display_name: "测试读者", has_avatar: false } },
      "/system/database-status": { status: "ready", schema_version: 31, required_schema_version: 31 },
      "/conversations": [{ id: 1, title: "图片消息排版", status: "active", summary: "", message_count: 5, task_status: "active", updated_at: "2026-10-27T00:00:00Z" }],
      "/chat/messages": [
        { id: 1, role: "user", content: "这是什么图片？", created_at: "2026-10-27T00:00:00Z", payload: { attachments: [attachment, pdfAttachment, documentAttachment] } },
        { id: 2, role: "assistant", content: "这是一张用于检查显示效果的示意图。", created_at: "2026-10-27T00:00:01Z" },
        { id: 3, role: "user", content: "", created_at: "2026-10-27T00:00:02Z", payload: { attachments: [{ ...attachment, id: "b".repeat(32), original_filename: "纯图片.png" }] } },
        { id: 4, role: "user", content: "这是一条用于验证多行排版的普通文字消息。".repeat(4), created_at: "2026-10-27T00:00:03Z" },
        { id: 5, role: "user", content: "你好", created_at: "2026-10-27T00:00:04Z" }
      ],
      "/agent/runs/current": { run: null },
      "/presentations": { jobs: [], next_cursor: null },
      "/document-reviews": { jobs: [] },
      "/agent/capabilities": { configured: true, active_model_name: "mock-model", tools: [], web_research: { enabled: false, provider: "none" } },
      "/attachments/config": { storage: "local", vision_enabled: true, checks: [] }
    };
    const writes: string[] = [];
    await page.addInitScript(value => {
      sessionStorage.setItem("tuantuan-auth-token", "image-message-test-token");
      localStorage.setItem("tuantuan-theme", value);
    }, theme);
    await page.route(`${baseURL}/**`, route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() !== "GET") writes.push(path);
      if (path === `/attachments/${documentAttachment.id}/file`) return route.fulfill({ contentType: "text/plain; charset=utf-8", body: "示例文件正文" });
      if (path.startsWith("/attachments/") && /\/(thumbnail|file)$/.test(path)) return route.fulfill({ contentType: "image/png", body: bytes });
      if (path === "/" || path.startsWith("/assets/") || /\.[a-z0-9]+$/i.test(path)) return route.continue();
      return path in responses ? route.fulfill({ json: responses[path] }) : route.fulfill({ status: 404, json: { detail: "Unhandled image-message test route" } });
    });
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.goto("/#/chat/1");
    const messages = page.locator(".message.user");
    const mixed = messages.nth(0);
    const documentCard = mixed.getByRole("group", { name: "消息附件" }).getByRole("button", { name: `预览 ${documentAttachment.original_filename}`, exact: true });
    const pdfCard = mixed.getByRole("button", { name: `预览 ${pdfAttachment.original_filename}`, exact: true });
    await expect(pdfCard.getByText("PDF", { exact: true })).toHaveCSS("background-color", "rgb(189, 63, 70)");
    await expect(documentCard.getByText("TXT", { exact: true })).toBeVisible();
    await expect(documentCard.getByText(documentAttachment.original_filename, { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "资料全文审阅" })).toHaveCount(0);
    await expect(mixed.getByRole("button", { name: "保存到我的文件" })).toHaveCount(0);
    await expect(mixed.locator("img")).toBeVisible();
    await expect(messages.nth(1).locator(".message-dialog")).toHaveCount(0);
    await expect(mixed.locator(".chat-history-attachment-name")).toHaveAttribute("title", attachment.original_filename);
    const output = resolve("..", "output", "playwright", "user-message-attachments");
    await mkdir(output, { recursive: true });

    for (const width of [1440, 768, 390]) {
      await page.setViewportSize({ width, height: 1100 });
      for (const message of await messages.all()) {
        await message.scrollIntoViewIfNeeded();
        await page.getByRole("textbox", { name: "输入消息", exact: true }).focus();
        await page.mouse.move(4, 70);
        const content = message.locator(".message-content");
        const actions = message.locator(".user-message-actions");
        const latest = await message.evaluate(el => el.classList.contains("is-latest"));
        await expect(actions).toHaveCSS("opacity", latest || hasTouch ? "1" : "0");
        await expect(actions).toHaveCSS("pointer-events", latest || hasTouch ? "auto" : "none");
        const contentBox = (await content.boundingBox())!;
        const actionBox = (await actions.boundingBox())!;
        const body = message.locator(".message-attachments, .message-dialog").last();
        const bodyBox = (await body.boundingBox())!;
        expect(Math.abs(actionBox.x + actionBox.width - bodyBox.x - bodyBox.width)).toBeLessThan(1);
        expect(Math.abs(actionBox.y - bodyBox.y - bodyBox.height - 4)).toBeLessThan(1);
        expect(actionBox.y + actionBox.height).toBeLessThanOrEqual(contentBox.y + contentBox.height + 1);
        if (hasTouch) {
          for (const button of await actions.getByRole("button").filter({ visible: true }).all()) {
            const hitTarget = (await button.boundingBox())!;
            expect(hitTarget.width).toBeGreaterThanOrEqual(44);
            expect(hitTarget.height).toBeGreaterThanOrEqual(44);
          }
        }

        // Hovering the message reveals its toolbar, and the toolbar must stay clickable.
        // A synthetic cursor walk is font-metric dependent across platforms, so assert
        // the outcome instead of re-playing the path.
        const edit = message.getByRole("button", { name: "编辑消息", exact: true });
        await message.hover();
        await expect(actions).toHaveCSS("opacity", "1");
        await expect(edit).toBeVisible();
        const save = actions.getByRole("button", { name: "保存到文件库", exact: true });
        if (await message.locator(".message-attachments").count()) {
          await expect(save).toHaveText("");
          const saveBox = (await save.boundingBox())!;
          const editBox = (await edit.boundingBox())!;
          expect(Math.abs(saveBox.y - editBox.y)).toBeLessThan(1);
          expect(saveBox.width).toBe(editBox.width);
          expect(saveBox.height).toBe(editBox.height);
        } else {
          await expect(save).toHaveCount(0);
        }
        await edit.click({ trial: true });
      }
      await messages.last().hover();
      await messages.last().getByRole("button", { name: "编辑消息", exact: true }).click();
      await expect(page.getByRole("textbox", { name: "编辑消息", exact: true })).toHaveValue("你好");
      await page.getByRole("button", { name: "取消", exact: true }).click();
      await mixed.getByRole("button", { name: `预览 ${attachment.original_filename}`, exact: true }).scrollIntoViewIfNeeded();
      await expect(mixed.locator("img")).toBeVisible();
      const cardBox = (await documentCard.boundingBox())!;
      const messageBox = (await mixed.locator(".message-dialog").boundingBox())!;
      expect(cardBox.y + cardBox.height).toBeLessThan(messageBox.y);
      expect(Math.abs(cardBox.x + cardBox.width - messageBox.x - messageBox.width)).toBeLessThan(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await expect.poll(() => page.getByRole("log").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await page.getByRole("log").evaluate(el => el.scrollTo({ top: 0 }));
      await page.getByRole("textbox", { name: "输入消息", exact: true }).focus();
      await page.mouse.move(4, 70);
      await page.screenshot({ path: resolve(output, `${theme}-${width}.png`), fullPage: true });
      if (theme === "dark" && width === 1440) await pdfCard.screenshot({ path: resolve(output, "pdf-attachment.png") });
    }
    await mixed.getByRole("button", { name: "编辑消息", exact: true }).focus();
    await expect(mixed.locator(".user-message-actions")).toHaveCSS("opacity", "1");
    await page.getByRole("textbox", { name: "输入消息", exact: true }).focus();
    await mixed.dispatchEvent("pointerdown", { pointerType: "touch" });
    await expect(mixed).toBeFocused();
    await expect(mixed.locator(".user-message-actions")).toHaveCSS("opacity", "1");
    await mixed.getByRole("button", { name: `预览 ${attachment.original_filename}`, exact: true }).click();
    await expect(page.getByRole("dialog", { name: `${attachment.original_filename} 预览`, exact: true })).toBeVisible();
    await page.getByRole("button", { name: "关闭附件预览", exact: true }).click();
    await documentCard.press("Enter");
    const preview = page.getByRole("dialog", { name: `${documentAttachment.original_filename} 预览`, exact: true });
    await expect(preview.getByText("示例文件正文")).toBeVisible();
    await expect(preview.getByRole("button", { name: "保存到我的文件" })).toBeEnabled();
    await expect(preview.getByText("全文审阅", { exact: true })).toBeVisible();
    await preview.getByRole("button", { name: "关闭附件预览", exact: true }).click();
    await expect(documentCard).toBeFocused();
    const save = mixed.getByRole("button", { name: "保存到文件库", exact: true });
    if (hasTouch) {
      await save.tap();
    } else {
      await save.focus();
      await save.press("Enter");
    }
    const result = page.getByRole("dialog", { name: "聊天成果", exact: true });
    const filename = result.getByRole("textbox", { name: "文件名", exact: true });
    await expect(filename).toHaveValue(attachment.original_filename);
    await result.getByRole("combobox", { name: "选择成果" }).selectOption(`attachment:${documentAttachment.id}`);
    await expect(filename).toHaveValue(documentAttachment.original_filename);
    await result.getByRole("button", { name: "关闭成果", exact: true }).click();
    (responses["/chat/messages"] as unknown[]).push({ id: 6, role: "assistant", content: "这是最新一条回答。", created_at: "2026-10-27T00:00:05Z" });
    await page.reload();
    await page.mouse.move(4, 70);
    await expect(page.locator(".message.assistant").last().locator(".message-actions")).toHaveCSS("opacity", "1");
    await expect(page.locator(".message.user").last().locator(".message-actions")).toHaveCSS("opacity", hasTouch ? "1" : "0");
    expect(writes).toEqual([]);

    const pendingPdf = { ...pdfAttachment, id: "e".repeat(32) };
    responses["/attachments"] = pendingPdf;
    responses[`/attachments/${pendingPdf.id}/parse`] = pendingPdf;
    responses[`/attachments/${pendingPdf.id}`] = {};
    let finishParse!: () => void;
    const parsing = new Promise<void>(resolve => { finishParse = resolve; });
    await page.route(`${baseURL}/attachments/${pendingPdf.id}/parse`, async route => {
      await parsing;
      await route.fallback();
    });
    await page.locator(".composer-file-input").setInputFiles({ name: pendingPdf.original_filename, mimeType: "application/pdf", buffer: Buffer.from("%PDF-fixture") });
    await expect(page.getByRole("status").filter({ hasText: "正在添加附件…" })).toBeVisible();
    finishParse();
    const inputSurface = page.locator(".creation-prompt-surface");
    const pending = inputSurface.getByRole("group", { name: "待发送附件" });
    const pendingCard = pending.getByRole("button", { name: `预览 ${pendingPdf.original_filename}`, exact: true });
    await expect(pendingCard.getByText("PDF", { exact: true })).toHaveCSS("background-color", "rgb(189, 63, 70)");
    const dimensions = (element: Element) => {
      const { width, height } = element.getBoundingClientRect();
      return { width, height };
    };
    const pendingSize = await pendingCard.evaluate(dimensions);
    const sentSize = await pdfCard.evaluate(dimensions);
    expect(pendingSize.width).toBeCloseTo(sentSize.width, 2);
    expect(pendingSize.height).toBeCloseTo(sentSize.height, 2);
    const remove = pending.getByRole("button", { name: `移除 ${pendingPdf.original_filename}`, exact: true });

    const pendingImage = { ...attachment, id: "f".repeat(32), original_filename: "待发送示意图.png" };
    responses["/attachments"] = pendingImage;
    responses[`/attachments/${pendingImage.id}/parse`] = pendingImage;
    responses[`/attachments/${pendingImage.id}`] = {};
    await page.locator(".composer-file-input").setInputFiles({ name: pendingImage.original_filename, mimeType: "image/png", buffer: bytes });
    const pendingImages = page.getByRole("group", { name: "待发送图片" });
    const pendingImageButton = pendingImages.getByRole("button", { name: `查看 ${pendingImage.original_filename}`, exact: true });
    await expect(pendingImageButton.locator("img")).toBeVisible();
    await expect(inputSurface.getByRole("group", { name: "待发送图片" })).toHaveCount(0);
    const imageBox = (await pendingImages.boundingBox())!;
    const inputBox = (await inputSurface.boundingBox())!;
    expect(imageBox.y + imageBox.height).toBeLessThanOrEqual(inputBox.y);
    if (theme === "dark") await page.screenshot({ path: resolve(output, "composer-separated-attachments.png") });
    await pendingImageButton.click();
    const imageDialog = page.getByRole("dialog", { name: `${pendingImage.original_filename} 预览`, exact: true });
    await expect(imageDialog.getByRole("img", { name: pendingImage.original_filename, exact: true })).toBeVisible();
    await imageDialog.getByRole("button", { name: "关闭附件预览", exact: true }).click();
    await pendingImages.getByRole("button", { name: `移除 ${pendingImage.original_filename}`, exact: true }).click();
    await expect(pendingImages).toHaveCount(0);
    await expect(pendingCard).toBeVisible();
    await remove.click();
    await expect(pending).toHaveCount(0);
    await expect(pdfCard).toHaveCount(1);
    expect(writes).toEqual([
      "/attachments", `/attachments/${pendingPdf.id}/parse`,
      "/attachments", `/attachments/${pendingImage.id}/parse`, `/attachments/${pendingImage.id}`, `/attachments/${pendingPdf.id}`,
    ]);

    const files = [attachment, { ...pdfAttachment, source_revision: "v1" }, { ...documentAttachment, source_revision: "v2" }];
    const created_at = "2026-10-27T00:00:00Z";
    const question = { id: 1, role: "user", created_at, content: "看一下我的简历", payload: { attachments: files } };
    const failure = { id: 2, role: "assistant", created_at, content: "任务规划失败，模型服务响应超时", payload: { agent: {
      provider: "test", platform: "local", rounds: 0, status: "failed", error: { code: "request_timeout", message: "超时", retryable: true },
      events: [{ round: 0, tool_call_id: "agent-plan", tool_name: "agent_planner", status: "failed", message: "超时" }]
    } } };
    responses["/chat/messages"] = [question, failure];
    const copied = files.map((file, index) => ({ ...file, id: String(index + 1).repeat(32) }));
    const branch = { id: 2, title: "简历分支", status: "active", message_count: 0, updated_at: created_at };
    responses[`/attachments/${copied[2].id}`] = {};
    await page.route(`${baseURL}/conversations/1/fork`, route => {
      expect(route.request().postDataJSON()).toEqual({ kernel: "tuantuan", before_message_id: 1, restore_attachments: true });
      responses["/conversations"] = [...responses["/conversations"] as object[], branch];
      responses["/chat/messages"] = [];
      return route.fulfill({ json: { ...branch, draft_attachments: copied } });
    });
    await page.route(`${baseURL}/ag-ui`, route => {
      const { threadId, runId, messages: sent, forwardedProps } = route.request().postDataJSON();
      const retry = threadId === "1";
      const content = retry ? question.content : "重点看项目经历";
      expect(sent).toMatchObject([{ role: "user", content }]);
      expect(forwardedProps).toMatchObject(retry ? {
        retryAssistantMessageId: 2, attachmentIds: files.map(file => file.id), visionAttachmentIds: [attachment.id], skillId: null, webSearch: false
      } : { conversationId: 2, attachmentIds: [copied[0].id, copied[1].id, pendingImage.id], visionAttachmentIds: [copied[0].id, pendingImage.id] });
      const userMessage = retry ? question : { id: 4, role: "user", content, created_at };
      const assistantMessage = { id: retry ? 3 : 5, role: "assistant", created_at, content: retry ? "已完成简历分析" : "已分析项目经历" };
      const events = [
        { type: "RUN_STARTED", threadId, runId },
        { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } },
        { type: "RUN_FINISHED", threadId, runId }
      ];
      return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
    });
    await page.reload();
    const composer = page.getByRole("textbox", { name: "输入消息", exact: true });
    await composer.fill("未发送的草稿");
    await page.getByRole("button", { name: "用原附件重试" }).press("Enter");
    await expect(page.getByText("已完成简历分析", { exact: true })).toBeVisible();
    await expect(messages).toHaveCount(1);
    await expect(page.getByText(failure.content, { exact: true })).toBeVisible();
    await expect(composer).toHaveValue("未发送的草稿");
    await mixed.hover();
    await mixed.getByRole("button", { name: "编辑消息", exact: true }).click();
    await expect(composer).toHaveValue(question.content);
    await pendingImages.getByRole("button", { name: `预览 ${attachment.original_filename}` }).click();
    await expect(page.getByRole("dialog", { name: `${attachment.original_filename} 预览` }).getByRole("img", { name: attachment.original_filename, exact: true })).toBeVisible();
    await page.getByRole("button", { name: "关闭附件预览", exact: true }).click();
    await expect(pendingCard).toBeVisible();
    await pending.getByRole("button", { name: `移除 ${documentAttachment.original_filename}` }).click();
    await page.locator(".composer-file-input").setInputFiles({ name: pendingImage.original_filename, mimeType: "image/png", buffer: bytes });
    await expect(pendingImageButton).toBeVisible();
    await composer.fill("重点看项目经历");
    if (hasTouch) await page.getByRole("button", { name: "发送", exact: true }).tap();
    if (!hasTouch) await composer.press("Enter");
    await expect(page.getByText("已分析项目经历", { exact: true })).toBeVisible();
  });
});
