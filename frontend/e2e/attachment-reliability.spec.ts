import { expect, test } from "./test-fixtures";

for (const [theme, hasTouch] of [["light", false], ["dark", false], ["light", true]] as const) test.describe(`${theme} / ${hasTouch ? "touch" : "mouse"}`, () => {
  test.use({ hasTouch });
  test("单项失败重试、刷新恢复、发送和跨行 PDF 定位", async ({ page, baseURL }) => {
    const width = hasTouch ? 390 : 1280;
    await page.setViewportSize({ width, height: 860 });
    await page.setContent('<p>Cover</p><p style="break-before:page;margin:80px;font-size:24px">Project Alpha<br>Delivery target</p>');
    const pdf = await page.pdf();
    const files = ["profile.pdf", "role.txt", "notes.txt"].map((original_filename, index) => ({
      original_filename, id: String(index + 1).repeat(32), kind: "document", parse_status: "parsed",
      content_type: index ? "text/plain" : "application/pdf", source_revision: String(index + 1).repeat(64),
    }));
    const created_at = "2026-10-27T00:00:00Z";
    const evidence = { citation_id: `e_${"b".repeat(32)}`, source_kind: "attachment", conversation_id: 1,
      attachment_id: files[0].id, source_revision: files[0].source_revision, block_id: "d".repeat(32),
      locator: { kind: "pdf_page", page: 2 }, title: "文档-1", excerpt: "Project Alpha Delivery target", excerpt_hash: "a".repeat(64) };
    const responses: Record<string, unknown> = {
      "/auth/me": { user: { id: 1, email: "reader@local.test", display_name: "测试读者", has_avatar: false } },
      "/system/database-status": { status: "ready", schema_version: 31, required_schema_version: 31 },
      "/conversations": [{ id: 1, title: "文件核对", status: "active", summary: "", message_count: 0, task_status: "active", updated_at: created_at }],
      "/chat/messages": [], "/agent/runs/current": { run: null }, "/presentations": { jobs: [], next_cursor: null },
      "/document-reviews": { jobs: [] }, "/agent/capabilities": { configured: true, active_model_name: "mock-model", tools: [] },
      "/attachments/config": { storage: "local", vision_enabled: true, checks: [] },
      "/conversations/1/attachments": [...files].reverse(),
      [`/attachments/${files[0].id}/versions/${evidence.source_revision}/blocks/${evidence.block_id}`]: {
        ...evidence, text: evidence.excerpt, is_current: true, original: { available: true, source_kind: "attachment", attachment_id: files[0].id, mime_type: "application/pdf" },
      },
    };
    const uploads: string[] = [];
    const sent: string[][] = [];
    await page.addInitScript(value => {
      sessionStorage.setItem("tuantuan-auth-token", "attachment-test-token");
      localStorage.setItem("tuantuan-theme", value);
    }, theme);
    await page.route(`${baseURL}/**`, route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/attachments") {
        const file = files.find(item => route.request().postDataBuffer()?.includes(item.original_filename))!;
        uploads.push(file.id);
        return route.fulfill({ json: file });
      }
      if (path.endsWith("/parse")) {
        const file = files.find(item => path.includes(item.id))!;
        if (file === files[1] && uploads.filter(id => id === file.id).length === 1) return route.fulfill({ status: 422, json: { detail: "解析失败" } });
        return route.fulfill({ json: file });
      }
      if (route.request().method() === "DELETE") return route.fulfill({ json: {} });
      if (path.endsWith("/file")) return route.fulfill({ contentType: "application/pdf", body: pdf });
      if (path === "/ag-ui") {
        const { threadId, runId, forwardedProps } = route.request().postDataJSON();
        sent.push(forwardedProps.attachmentIds);
        const userMessage = { id: 1, role: "user", content: "核对材料", created_at, payload: { attachments: files } };
        const assistantMessage = { id: 2, role: "assistant", created_at, content: `项目经历 [[cite:${evidence.citation_id}]]`, payload: { agent: {
          status: "done", provider: "test", platform: "local", rounds: 1, events: [], evidence: [evidence],
          attachment_readings: files.map(file => ({ attachment_id: file.id, source_revision: file.source_revision, status: "full", excerpt_count: 1 })),
        } } };
        responses["/chat/messages"] = [userMessage, assistantMessage];
        const events = [{ type: "RUN_STARTED", threadId, runId }, { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } }, { type: "RUN_FINISHED", threadId, runId }];
        return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
      }
      if (path === "/" || path.startsWith("/assets/") || /\.[a-z0-9]+$/i.test(path)) return route.continue();
      return path in responses ? route.fulfill({ json: responses[path] }) : route.fulfill({ status: 404, json: {} });
    });
    await page.goto("/#/chat/1");
    const composer = page.getByRole("textbox", { name: "输入消息", exact: true });
    await composer.fill("核对材料");
    await page.locator(".composer-file-input").setInputFiles(files.map(file => ({ name: file.original_filename, mimeType: file.content_type, buffer: file === files[0] ? pdf : Buffer.from("fixture") })));
    const pending = page.getByRole("group", { name: "待发送附件" }).getByRole("button", { name: /^预览 / });
    await expect(pending).toHaveCount(2);
    if (!hasTouch) await composer.press("Enter");
    const retry = page.getByRole("button", { name: "重试 role.txt" });
    if (hasTouch) await retry.tap();
    if (!hasTouch) await retry.press("Enter");
    await expect(pending).toHaveCount(3);
    expect(sent).toEqual([]);
    expect(uploads.sort()).toEqual([...files.map(file => file.id), files[1].id].sort());
    await page.reload();
    await expect(composer).toHaveValue("核对材料");
    await expect(pending).toHaveCount(3);
    if (hasTouch) await page.getByRole("button", { name: "发送", exact: true }).tap();
    if (!hasTouch) await composer.press("Enter");
    const summary = page.getByText("附件阅读范围 · 3 份");
    await expect(summary).toBeVisible();
    expect(sent).toEqual([files.map(file => file.id)]);
    await page.reload();
    await expect(summary).toBeVisible();
    await expect(pending).toHaveCount(0);
    const details = page.locator(".attachment-readings");
    if (hasTouch) await summary.tap();
    if (!hasTouch) await details.locator("summary").press("Enter");
    const source = details.getByRole("button", { name: /核对来源：profile.pdf，第 2 页/ });
    await source.press("Enter");
    const marks = page.locator(".fl-pdf-text mark");
    await expect(marks).toHaveText(["Project Alpha", "Delivery target"]);
    const firstWidth = (await marks.first().boundingBox())!.width;
    await page.getByRole("button", { name: "放大 PDF" }).click();
    await expect.poll(async () => (await marks.first().boundingBox())?.width).toBeGreaterThan(firstWidth * 1.2);
    // 合成页只有两行黑字，逐行核对缩放后的高亮区域确实覆盖画布上的字形。
    for (const mark of await marks.all()) {
      expect(await mark.evaluate(node => {
        const canvas = node.closest(".fl-pdf-sheet")!.querySelector("canvas")!;
        const box = canvas.getBoundingClientRect();
        const rect = node.getBoundingClientRect();
        const scale = canvas.width / box.width;
        const pixels = canvas.getContext("2d")!.getImageData((rect.x - box.x) * scale, (rect.y - box.y) * scale, rect.width * scale, rect.height * scale);
        return pixels.data.some((channel, index) => index % 4 === 0 && channel < 128);
      })).toBe(true);
    }
    const frame = page.getByRole("region", { name: "PDF 页面" });
    await frame.press("ArrowLeft");
    await expect(marks).toHaveCount(0);
    await frame.press("ArrowRight");
    await expect(marks).toHaveText(["Project Alpha", "Delivery target"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await expect(source).toBeFocused();
  });
});
