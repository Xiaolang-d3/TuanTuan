import { randomUUID } from "node:crypto";
import type { APIResponse } from "@playwright/test";
import { COOKIE_SESSION_MARKER, SESSION_HEADER } from "../src/api/sessionHeaders";
import { expect, seedFirstRunDone, test } from "./test-fixtures";

test.use({ baseURL: "http://127.0.0.1:4184" });

async function readJson<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

type Catalog = { connections: { id: string; name: string }[]; profiles: { id: string; model_name: string }[]; purpose_version: number };

test("built-in image skill generates, references and edits with review and disconnect recovery", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(60_000);
  const email = `image-skill-${randomUUID()}@local.test`;
  const session = await readJson<{ session_id: string }>(await page.request.post("/auth/register", {
    headers: { [SESSION_HEADER]: COOKIE_SESSION_MARKER },
    data: { email, password: "synthetic-image-skill-password" }
  }));
  const headers = { [SESSION_HEADER]: session.session_id };
  const connectionName = "E2E Images and Vision";
  const connection = await readJson<Catalog>(await page.request.post("/agent/model-connections", {
    headers, data: { name: connectionName, model_base_url: "https://image-skill.example.test/v1", model_protocol: "openai",
      model_name: "gpt-4o", api_key: "synthetic-image-skill-key" }
  }));
  const service = connection.connections.find(item => item.name === connectionName)!;
  const catalog = await readJson<Catalog>(await page.request.post("/agent/model-profiles", {
    headers, data: { connection_id: service.id, model_name: "gpt-image-1" }
  }));
  const imageProfile = catalog.profiles.find(item => item.model_name === "gpt-image-1")!;
  await readJson(await page.request.post("/agent/model-defaults/image", {
    headers, data: { profile_id: imageProfile.id, expected_version: catalog.purpose_version }
  }));

  await seedFirstRunDone(page, email);
  await page.route(/^https?:\/\//, route => new URL(route.request().url()).origin === baseURL ? route.fallback() : route.abort());
  await page.goto("/#/chat");
  const skillTrigger = page.getByRole("button", { name: "技能", exact: true });
  const skill = page.getByRole("dialog", { name: "可用技能" }).getByRole("button", { name: "生图与改图", exact: true });
  const log = page.getByRole("log");
  const figures = log.getByRole("figure", { name: "模型生成图片", exact: true });
  const reviewText = "图片已生成，主体、构图和画面文字已检查。";
  const prompts = ["画一张夏日海报，并检查画面", "参考这张图，做一张海报，并检查构图", "把背景换成蓝色，并检查主体"];
  const assets: { id: string; width: number; taskId: string; messageId: number }[] = [];

  for (const [index, prompt] of prompts.entries()) {
    if (index === 1) {
      const png = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 32;
        const context = canvas.getContext("2d")!;
        context.fillStyle = "red";
        context.fillRect(0, 0, 32, 32);
        return canvas.toDataURL("image/png").split(",")[1];
      });
      await page.getByRole("button", { name: "添加资料", exact: true }).click();
      const choosing = page.waitForEvent("filechooser");
      await page.getByRole("menuitem", { name: "上传文件", exact: true }).click();
      await (await choosing).setFiles({ name: "reference.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
      await expect(page.getByRole("button", { name: "移除 reference.png", exact: true })).toBeVisible();
    }

    if (await skillTrigger.getAttribute("title") !== "当前技能：生图与改图") {
      await skillTrigger.click();
      await expect(skill).toHaveAttribute("aria-pressed", "false");
      await skill.click();
    }
    await expect(skillTrigger).toHaveAttribute("title", "当前技能：生图与改图");
    await page.getByRole("textbox", { name: "输入消息", exact: true }).fill(prompt);
    const streaming = page.waitForResponse(response => new URL(response.url()).pathname === "/ag-ui" && response.request().method() === "POST");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const stream = await streaming;
    expect(stream.ok()).toBe(true);
    const input = stream.request().postDataJSON();
    expect(input.forwardedProps.skillId).toBe("imagegen");
    expect(input.forwardedProps.attachmentIds).toHaveLength(index === 1 ? 1 : 0);
    expect(input.forwardedProps.visionAttachmentIds).toEqual(input.forwardedProps.attachmentIds);
    const events = (await stream.text()).split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    expect(events.filter(event => event.type === "RUN_STARTED")).toMatchObject([{ runId: input.runId }]);
    expect(events.filter(event => event.name === "tuantuan.agent_event").map(event => [event.value.tool_name, event.value.status])).toEqual([
      ["image_generation", "running"], ["image_generation", "running"], ["image_generation", "done"],
      ["image_review", "running"], ["image_review", "done"]
    ]);
    const generated = events.find(event => event.name === "tuantuan.agent_event" && event.value.tool_name === "image_generation" && event.value.status === "done").value;
    const reviewed = events.find(event => event.name === "tuantuan.agent_event" && event.value.tool_name === "image_review" && event.value.status === "done").value;
    const [id] = generated.data.asset_ids;
    const width = 48 + index * 8;
    expect(generated.data.asset_ids).toEqual([id]);
    expect(reviewed).toMatchObject({ tool_call_id: `${input.runId}:image_review`, data: {
      task_id: generated.data.task_id, review: { status: "pass", source_compared: index > 0,
        checks: ["subject", "composition", "text"].map(criterion => ({ asset_id: id, criterion, status: "pass", evidence: `已核对 ${width} 像素宽的测试图` })) }
    } });
    const snapshot = events.find(event => event.type === "STATE_SNAPSHOT").snapshot.tuantuan;
    expect(snapshot.assistantMessage).toMatchObject({ content: reviewText, payload: { agent: { assets: [{ id, width }] } } });
    expect(events.at(-1)).toMatchObject({ type: "RUN_FINISHED", runId: input.runId, result: { assistantMessageId: snapshot.assistantMessage.id } });
    assets.push({ id, width, taskId: generated.data.task_id, messageId: snapshot.assistantMessage.id });
    await expect(figures).toHaveCount(index + 1);
    await expect(figures.nth(index).locator("img")).toHaveJSProperty("naturalWidth", width);
  }

  await expect(page).toHaveURL(/#\/chat\/\d+$/);
  const conversationId = Number(new URL(page.url()).hash.split("/").at(-1));
  const studio = await readJson<{ items: unknown[] }>(await page.request.get("/image-studio/history", { headers }));
  expect(studio.items).toHaveLength(3);
  expect(studio.items).toEqual(expect.arrayContaining(assets.map(({ id, width, taskId }, index) => expect.objectContaining({
    id: taskId, conversation_id: conversationId, status: "done", assets: [expect.objectContaining({ id, width })],
    source_asset_id: index === 2 ? assets[1].id : null
  }))));

  await page.reload();
  const outputs = log.getByRole("region", { name: "输出结果", exact: true });
  await expect(outputs.getByText(reviewText, { exact: true })).toHaveCount(3);
  await expect(log.getByText("模型看图", { exact: true })).toHaveCount(1);
  await expect(figures).toHaveCount(3);
  for (const [index, prompt] of prompts.entries()) {
    await expect(log.getByText(prompt, { exact: true })).toBeVisible();
    const figure = figures.nth(index);
    await figure.scrollIntoViewIfNeeded();
    await expect(figure.locator("img")).toHaveJSProperty("naturalWidth", assets[index].width);
  }
  const lastProcess = log.getByRole("region", { name: "思考与执行过程", exact: true }).last();
  await lastProcess.getByRole("button", { name: "展开思考与执行过程", exact: true }).click();
  await expect(lastProcess.getByText("成品已就绪", { exact: true })).toBeVisible();
  await expect(lastProcess.getByText(reviewText, { exact: true })).toBeVisible();

  const messages = await readJson(await page.request.get(`/chat/messages?conversation_id=${conversationId}`, { headers }));
  expect(messages).toMatchObject(assets.flatMap(({ id, messageId }, index) => [
    { role: "user", content: prompts[index] },
    { role: "assistant", id: messageId, payload: { agent: { assets: [{ id }], events: [
      { tool_name: "image_generation", status: "done" },
      { tool_name: "image_review", status: "done" }
    ] } } }
  ]));

  await skillTrigger.click();
  await skill.click();
  const interruptedPrompt = "画一张夏日海报，标题为「断线恢复」，并检查文字";
  await page.getByRole("textbox", { name: "输入消息", exact: true }).fill(interruptedPrompt);
  const imageRun = page.waitForResponse(response => new URL(response.url()).pathname === "/ag-ui");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const runId = (await imageRun).request().postDataJSON().runId;
  const readRun = async () => (await readJson<{ run: { run_id: string; status: string; can_resume: boolean } }>(
    await page.request.get(`/agent/runs/current?conversation_id=${conversationId}`, { headers })
  )).run;
  await expect.poll(async () => readJson<boolean>(
    await page.request.get("/__e2e/image-review-started", { headers })
  )).toBe(true);
  const beforeDisconnect = await readJson<{ items: { id: string; assets: { id: string }[] }[] }>(
    await page.request.get("/image-studio/history", { headers })
  );
  const originalTask = beforeDisconnect.items.find(item => !assets.some(asset => asset.taskId === item.id));
  expect(originalTask?.assets).toHaveLength(1);
  const chatUrl = page.url();
  await page.goto("about:blank");
  await expect.poll(readRun).toMatchObject({
    run_id: runId, status: "interrupted", can_resume: true, progress: { stage: "reviewing", revision: 4 }
  });
  await page.goto(chatUrl);
  await expect(page.getByRole("region", { name: "任务恢复提示" })).toContainText("正在检查主体、构图和画面文字");
  await page.screenshot({ path: testInfo.outputPath("image-progress.png") });
  const resumed = page.waitForResponse(response => new URL(response.url()).pathname === "/ag-ui");
  await page.getByRole("button", { name: "继续执行", exact: true }).click();
  const resumedResponse = await resumed;
  expect(resumedResponse.request().postDataJSON().runId).toBe(runId);
  const progress = (await resumedResponse.text()).split("\n").filter(line => line.startsWith("data: "))
    .map(line => JSON.parse(line.slice(6))).filter(event => event.name === "tuantuan.progress");
  expect(progress.map(event => event.value.revision)).toEqual([4, 5, 6, 7]);
  expect((await readRun()).progress).toEqual(progress.at(-1).value);
  await expect(outputs.getByText(reviewText, { exact: true })).toHaveCount(4);
  await expect(figures).toHaveCount(4);
  await expect(figures.last().locator("img")).toHaveJSProperty("naturalWidth", 48);
  await expect(log.getByText(interruptedPrompt, { exact: true })).toHaveCount(1);
  const finalStudio = await readJson<{ items: unknown[] }>(await page.request.get("/image-studio/history", { headers }));
  expect(finalStudio.items).toHaveLength(4);
  expect(finalStudio.items).toContainEqual(expect.objectContaining({
    id: originalTask?.id,
    assets: [expect.objectContaining({ id: originalTask?.assets[0].id })]
  }));
  await figures.last().scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("image-recovery.png") });
});
