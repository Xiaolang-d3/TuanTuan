import { randomUUID } from "node:crypto";
import { COOKIE_SESSION_MARKER, SESSION_HEADER } from "../src/api/sessionHeaders";
import { expect, seedFirstRunDone, test } from "./test-fixtures";

test.use({ baseURL: "http://127.0.0.1:4184" });

for (const { width, theme } of [{ width: 1280, theme: "light" }, { width: 375, theme: "dark" }]) {
  test(`knowledge evidence and review persist at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    const email = `review-${randomUUID()}@local.test`;
    const session = await page.request.post("/auth/register", {
      headers: { [SESSION_HEADER]: COOKIE_SESSION_MARKER }, data: { email, password: randomUUID() }
    });
    await expect(session).toBeOK();
    const headers = { [SESSION_HEADER]: (await session.json()).session_id };
    const excerpt = "读书会改为每月的第一个周末举行。";
    const source = await page.request.post("/library/sources", { headers, data: { title: "读书会纪要", content: excerpt } });
    await expect(source).toBeOK();
    const statement = "每月举办一次读书会";
    const proposal = await page.request.post("/library/facts", { headers, data: {
      category: "knowledge", statement, source_id: (await source.json()).source.id, excerpt, locator: "议程第二项"
    } });
    await expect(proposal).toBeOK();

    await seedFirstRunDone(page, email);
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem("tuantuan-theme", value), theme);
    await page.goto("/#/chat/library");
    const openKnowledge = page.getByRole("navigation", { name: "资料库导航" }).getByRole("button", { name: "知识", exact: true });
    await openKnowledge.press("Enter");
    const search = page.getByRole("searchbox", { name: "搜索知识" });
    await search.fill("未收录的提案");
    await expect(page.getByText("没有找到匹配的知识")).toBeVisible();
    await search.fill("议程第二项");
    await expect(page.getByText(statement, { exact: true })).toBeVisible();
    await page.locator("summary").filter({ hasText: "来源证据" }).press("Enter");
    await expect(page.getByText(excerpt, { exact: true })).toBeVisible();
    await expect(page.getByText("读书会纪要", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath("knowledge-evidence.png"), animations: "disabled" });

    await page.getByRole("button", { name: "确认", exact: true }).click();
    await expect(page.getByRole("region", { name: "已确认知识" })).toContainText(statement);
    await page.reload();
    await openKnowledge.click();
    await page.getByRole("combobox", { name: "知识状态" }).selectOption({ label: "已确认" });
    await expect(page.getByRole("region", { name: "已确认知识" })).toContainText(statement);
  });
}
