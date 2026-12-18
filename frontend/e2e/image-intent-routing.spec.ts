import { randomUUID } from "node:crypto";
import type { APIResponse, Page } from "@playwright/test";
import { COOKIE_SESSION_MARKER, SESSION_HEADER } from "../src/api/sessionHeaders";
import { expect, seedFirstRunDone, test } from "./test-fixtures";

test.use({ baseURL: "http://127.0.0.1:4184" });

// 用户报告的原始失败描述：没有生图动词，也没有任何固定画面词表能覆盖的对象。
const DESCRIPTION = "冷灰无缝背景上的3D奇幻道具静物：左侧微开的橡木宝箱，清晰木纹、铁包角与成排金属铆钉；右侧一盏发光的旧黄铜提灯，玻璃罩内暖黄光；前景散落宝石、铜币、丝带结和玻璃珠。柔光从左前方打下，突出木纹与铆钉高光，阴影柔软，博物馆陈列风格，写实PBR，浅景深。";
const DELIVERY_TEXT = "图片已生成。";

type Catalog = { connections: { id: string; name: string }[]; profiles: { id: string; model_name: string }[]; purpose_version: number };

async function readJson<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

async function configureImageService(page: Page) {
  const email = `image-intent-${randomUUID()}@local.test`;
  const session = await readJson<{ session_id: string }>(await page.request.post("/auth/register", {
    headers: { [SESSION_HEADER]: COOKIE_SESSION_MARKER },
    data: { email, password: "synthetic-image-skill-password" }
  }));
  const headers = { [SESSION_HEADER]: session.session_id };
  const connection = await readJson<Catalog>(await page.request.post("/agent/model-connections", {
    headers, data: { name: "E2E Images and Vision", model_base_url: "https://image-skill.example.test/v1", model_protocol: "openai",
      model_name: "gpt-4o", api_key: "synthetic-image-skill-key" }
  }));
  const service = connection.connections.find(item => item.name === "E2E Images and Vision")!;
  const catalog = await readJson<Catalog>(await page.request.post("/agent/model-profiles", {
    headers, data: { connection_id: service.id, model_name: "gpt-image-1" }
  }));
  const imageProfile = catalog.profiles.find(item => item.model_name === "gpt-image-1")!;
  await readJson(await page.request.post("/agent/model-defaults/image", {
    headers, data: { profile_id: imageProfile.id, expected_version: catalog.purpose_version }
  }));
  await seedFirstRunDone(page, email);
  await page.route(/^https?:\/\//, route => new URL(route.request().url()).origin === "http://127.0.0.1:4184" ? route.fallback() : route.abort());
}

async function send(page: Page, text: string) {
  await page.getByRole("textbox", { name: "输入消息", exact: true }).fill(text);
  const streaming = page.waitForResponse(response => new URL(response.url()).pathname === "/ag-ui" && response.request().method() === "POST");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const stream = await streaming;
  expect(stream.ok()).toBe(true);
  return stream;
}

async function selectImageSkill(page: Page) {
  const active = page.getByRole("status", { name: "当前技能：生图与改图" });
  if (await active.count() > 0) return;
  const input = page.getByRole("textbox", { name: "输入消息", exact: true });
  await input.fill("/");
  const menu = page.getByRole("listbox", { name: "快捷指令" });
  await menu.getByRole("option", { name: /生图与改图/ }).click();
  await expect(active).toBeVisible();
}

test("a bare scene description is generated once the image skill is selected", async ({ page }) => {
  test.setTimeout(60_000);
  await configureImageService(page);
  await page.goto("/#/chat");
  await selectImageSkill(page);
  const stream = await send(page, DESCRIPTION);
  expect(stream.request().postDataJSON().forwardedProps.skillId).toBe("imagegen");
  const log = page.getByRole("log");
  const figure = log.getByRole("figure", { name: "模型生成图片", exact: true });
  await expect(figure.locator("img")).toHaveJSProperty("naturalWidth", 48);
  await expect(log.getByText("请明确要生成的新图", { exact: false })).toHaveCount(0);
  await page.reload();
  await expect(log.getByText(DELIVERY_TEXT, { exact: true })).toBeVisible();
  await expect(figure.locator("img")).toHaveJSProperty("naturalWidth", 48);
});

test("plain chat asks for authorization without spending, then the skill reuses the kept description", async ({ page }) => {
  test.setTimeout(60_000);
  await configureImageService(page);
  await page.goto("/#/chat");
  const log = page.getByRole("log");
  const figures = log.getByRole("figure", { name: "模型生成图片", exact: true });

  const plain = await send(page, DESCRIPTION);
  expect(plain.request().postDataJSON().forwardedProps.skillId).toBeUndefined();
  await expect(log.getByText("需要你明确授权", { exact: false })).toBeVisible();
  await expect(figures).toHaveCount(0);

  await selectImageSkill(page);
  const confirmed = await send(page, "按刚才的描述生成");
  expect(confirmed.request().postDataJSON().forwardedProps.skillId).toBe("imagegen");
  await expect(figures).toHaveCount(1);
  await expect(figures.first().locator("img")).toHaveJSProperty("naturalWidth", 48);
  await page.reload();
  await expect(figures).toHaveCount(1);
  await expect(log.getByText(DELIVERY_TEXT, { exact: true })).toBeVisible();
});
